//! Reading the Postgres of the Node server, which owns the schema. Each query is
//! a file of `queries/`, tested on it by `tests/rustParityQueries.test.ts`.

use std::{
    error::Error,
    fmt,
    future::Future,
    iter::successors,
    pin::Pin,
    sync::atomic::{AtomicBool, Ordering},
    task::{Context, Poll},
    time::Duration,
};

use deadpool_postgres::{Manager, ManagerConfig, Object, Pool, RecyclingMethod, Runtime, Timeouts};
use tokio::time::{Instant, timeout, timeout_at};
use tokio_postgres::{
    Config, Row,
    config::{SslMode, SslNegotiation},
    types::{ToSql, Type},
};
use tokio_postgres_rustls::MakeRustlsConnect;

type Failure = Box<dyn Error + Send + Sync>;

/// `COMMIT` was sent and its answer never came: the write may or may not be in Postgres.
#[derive(Debug)]
pub(crate) struct CommitUncertain;

impl fmt::Display for CommitUncertain {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("no answer to the commit, the write may have been made")
    }
}

impl Error for CommitUncertain {}

pub(crate) fn commit_uncertain(error: &(dyn Error + 'static)) -> bool {
    error.downcast_ref::<CommitUncertain>().is_some()
}

/// No pool connection could be taken in time: nothing was sent to Postgres, so
/// a canvas owner keeps its state instead of treating this as a doubt.
#[derive(Debug)]
pub(crate) struct PoolWait;

impl fmt::Display for PoolWait {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("no database connection in time")
    }
}

impl Error for PoolWait {}

pub(crate) fn pool_wait(error: &(dyn Error + 'static)) -> bool {
    error.downcast_ref::<PoolWait>().is_some()
}

/// Past this Node answers, sooner than a person would notice.
const TIMEOUT: Duration = Duration::from_millis(500);

/// A write, or a read of what Rust owns, has no Node to hand the request to: it
/// waits as long as a person would. A write is not committed past that.
const OWNED_TIMEOUT: Duration = Duration::from_secs(5);

/// Once `COMMIT` is sent nothing takes the write back: an error would be wrong
/// about it. `ANSWER_TIMEOUT_MS` of `server/rustOwned.ts` covers both waits.
const COMMIT_TIMEOUT: Duration = Duration::from_secs(10);

/// Postgres gives a statement up sooner than its client does, or it would go on
/// waiting for a lock for nobody. In one trip, and for this transaction only: a
/// shared pooler may give the connection to someone else next.
const BEGIN: &str = "begin; set local statement_timeout = '4s'";

/// The owner's transaction holds the canvas lock: when its connection is lost
/// without a close, Postgres must end it by itself, or no reload gets the lock.
const BEGIN_OWNER: &str = "begin; set local statement_timeout = '4s'; set local idle_in_transaction_session_timeout = '15s'";

/// One consistent read of several tables, all on the same connection.
const BEGIN_READ_ONLY: &str = "begin transaction isolation level repeatable read read only; set local statement_timeout = '4s'";

/// To open a connection, which may take several trips to a database far away.
/// Until then a database that hangs keeps every place, even once it is back.
const OPEN_TIMEOUT: Duration = Duration::from_secs(3);

const CONNECTIONS: usize = 5;

/// One value given to a write query.
pub(crate) enum Value<'a> {
    Text(&'a str),
    Bigint(i64),
    Bool(bool),
    Nullable(Option<&'a str>),
}

/// A value owned by the caller, for a write whose values are computed first.
#[derive(Clone)]
pub(crate) enum Param {
    Text(String),
    Bigint(i64),
    Integer(i32),
    Double(f64),
    Bool(bool),
    NullableText(Option<String>),
    NullableBigint(Option<i64>),
    NullableDouble(Option<f64>),
    NullableBool(Option<bool>),
    TextArray(Vec<String>),
    NullableTextArray(Vec<Option<String>>),
    BigintArray(Vec<i64>),
    DoubleArray(Vec<f64>),
    NullableDoubleArray(Vec<Option<f64>>),
    NullableBoolArray(Vec<Option<bool>>),
}

/// Whether this process can keep named statements on its pooled connections.
/// A shared pooler that moves a connection between backends answers that the
/// name is unknown or taken; the unnamed path then serves every read.
static STATEMENT_CACHE: AtomicBool = AtomicBool::new(true);

fn statement_name_lost(error: &tokio_postgres::Error) -> bool {
    error.as_db_error().is_some_and(|db| {
        matches!(
            db.code(),
            &tokio_postgres::error::SqlState::INVALID_SQL_STATEMENT_NAME
                | &tokio_postgres::error::SqlState::DUPLICATE_PSTATEMENT
        )
    })
}

pub struct Database(Pool);

impl Database {
    /// Opens no connection yet: a database that is down leaves each request to Node.
    /// `ssl_mode` is `PGSSLMODE`.
    pub fn new(url: &str, ssl_mode: Option<&str>) -> Result<Self, Failure> {
        let manager = Manager::from_config(
            connection(url, ssl_mode)?,
            MakeRustlsConnect::with_webpki_roots(),
            ManagerConfig {
                // The others ask the database first, which doubles the trips.
                recycling_method: RecyclingMethod::Fast,
            },
        );
        let pool = Pool::builder(manager)
            .max_size(CONNECTIONS)
            .runtime(Runtime::Tokio1)
            .create_timeout(Some(OPEN_TIMEOUT))
            .build()?;
        Ok(Self(pool))
    }

    /// For a request that goes to Node when this fails.
    pub(crate) async fn rows(&self, query: &str, parameters: &[&str]) -> Result<Vec<Row>, Failure> {
        self.read(query, parameters, TIMEOUT).await
    }

    /// For a request only this server answers.
    pub(crate) async fn owned_rows(
        &self,
        query: &str,
        parameters: &[&str],
    ) -> Result<Vec<Row>, Failure> {
        self.read(query, parameters, OWNED_TIMEOUT).await
    }

    /// Several reads on one connection, in one repeatable-read transaction that
    /// cannot write. Every statement has 4 s, the whole read 5 s. A read that
    /// runs late is closed with its transaction, never returned to the pool.
    pub(crate) async fn owned_snapshot(
        &self,
        statements: &[(&str, &[&str])],
    ) -> Result<Vec<Vec<Row>>, Failure> {
        let deadline = Instant::now() + OWNED_TIMEOUT;
        let mut open = Open(Some(self.connection(deadline).await?));
        let client = open.0.as_ref().ok_or("no connection")?;
        let ran = timeout_at(deadline, async {
            client.batch_execute(BEGIN_READ_ONLY).await?;
            let mut results = Vec::with_capacity(statements.len());
            for (query, parameters) in statements {
                let typed: Vec<(&(dyn ToSql + Sync), Type)> = parameters
                    .iter()
                    .map(|parameter| (parameter as _, Type::TEXT))
                    .collect();
                results.push(client.query_typed(query, &typed).await?);
            }
            client.batch_execute("commit").await?;
            Ok::<_, tokio_postgres::Error>(results)
        })
        .await;
        match ran {
            Ok(Ok(rows)) => {
                drop(open.0.take());
                Ok(rows)
            }
            Ok(Err(error)) => Err(error.into()),
            Err(_) => Err("no answer in time".into()),
        }
    }

    async fn read(
        &self,
        query: &str,
        parameters: &[&str],
        limit: Duration,
    ) -> Result<Vec<Row>, Failure> {
        let typed: Vec<(&(dyn ToSql + Sync), Type)> = parameters
            .iter()
            .map(|parameter| (parameter as _, Type::TEXT))
            .collect();
        let deadline = Instant::now() + limit;
        let client = self.connection(deadline).await?;
        let ran = timeout_at(deadline, async {
            // Keep a named statement per connection for the repeated reads, as
            // long as the database keeps it. A shared pooler may move the next
            // request to another backend, where that name is unknown: then fall
            // back to an unnamed statement for good.
            if !STATEMENT_CACHE.load(Ordering::Relaxed) {
                return client.query_typed(query, &typed).await;
            }
            let types = vec![Type::TEXT; parameters.len()];
            let statement = match client.prepare_typed_cached(query, &types).await {
                Ok(statement) => statement,
                Err(error) if statement_name_lost(&error) => {
                    STATEMENT_CACHE.store(false, Ordering::Relaxed);
                    return client.query_typed(query, &typed).await;
                }
                Err(error) => return Err(error),
            };
            let values: Vec<&(dyn ToSql + Sync)> = parameters
                .iter()
                .map(|parameter| parameter as &(dyn ToSql + Sync))
                .collect();
            match client.query(&statement, &values).await {
                Err(error) if statement_name_lost(&error) => {
                    client.statement_cache.clear();
                    STATEMENT_CACHE.store(false, Ordering::Relaxed);
                    client.query_typed(query, &typed).await
                }
                other => other,
            }
        })
        .await;
        let Ok(rows) = ran else {
            // Its other end may be gone without a word: back in the pool, it
            // would make the next requests wait too. One just opened may only
            // have come late: the next request finds it ready.
            if Object::metrics(&client).recycle_count > 0 {
                drop(Object::take(client));
            }
            return Err("no answer in time".into());
        };
        Ok(rows?)
    }

    /// Opened on its own, or each request would give up the connection it opens,
    /// and the next one start again. This way a later request finds it open.
    async fn connection(&self, deadline: Instant) -> Result<Object, Failure> {
        let pool = self.0.clone();
        let timeouts = Timeouts {
            wait: Some(deadline.saturating_duration_since(Instant::now())),
            ..pool.timeouts()
        };
        let opening = tokio::spawn(async move { pool.timeout_get(&timeouts).await });
        match timeout_at(deadline, opening).await {
            Ok(Ok(Ok(client))) => Ok(client),
            Ok(Ok(Err(deadpool_postgres::PoolError::Timeout(_)))) | Err(_) => Err(PoolWait.into()),
            Ok(Ok(Err(error))) => Err(error.into()),
            Ok(Err(error)) => Err(error.into()),
        }
    }

    /// Runs one statement in a transaction, and returns its `returning` rows.
    /// Postgres finishes a statement it has begun even when its client is gone,
    /// and commits one that stands on its own. `COMMIT` is therefore only sent
    /// once the statement has answered: a write given up on, or cut by the end
    /// of this process, is rolled back. A connection whose transaction did not
    /// end is closed, which rolls it back, never returned to the pool.
    pub(crate) async fn write(
        &self,
        query: &str,
        parameters: &[Value<'_>],
    ) -> Result<Vec<Row>, Failure> {
        self.transaction(&[], query, parameters).await
    }

    /// The same, once no other transaction holds the lock. It is a statement of
    /// its own: the one after it then sees what the previous holder wrote.
    pub(crate) async fn write_locked(
        &self,
        lock: (&str, &str),
        query: &str,
        parameters: &[Value<'_>],
    ) -> Result<Vec<Row>, Failure> {
        self.transaction(&[lock], query, parameters).await
    }

    /// Several statements in one transaction, with values computed by the
    /// caller. Each keeps the rows of its `returning`, in the order given.
    pub(crate) async fn write_owned_steps(
        &self,
        statements: &[(&str, Vec<Param>)],
    ) -> Result<Vec<Vec<Row>>, Failure> {
        self.write_owned_locks(&[], statements).await
    }

    pub(crate) async fn write_owned_locks(
        &self,
        locks: &[(&str, &str)],
        statements: &[(&str, Vec<Param>)],
    ) -> Result<Vec<Vec<Row>>, Failure> {
        let typed: Vec<_> = statements
            .iter()
            .map(|(query, parameters)| (*query, owned_typed(parameters)))
            .collect();
        self.write_typed_steps(locks, &typed, None).await
    }

    /// The canvas owner's write: the same transaction, with a budget counted
    /// from `asked_at`, when the operation entered the canvas queue. A pool
    /// wait ends with `PoolWait`, and the caller keeps its memory since nothing
    /// reached Postgres.
    pub(crate) async fn write_owner_steps(
        &self,
        lock: Option<(&str, &str)>,
        statements: &[(&str, Vec<Param>)],
        asked_at: Instant,
    ) -> Result<Vec<Vec<Row>>, Failure> {
        match lock {
            Some(lock) => self.write_owner_locks(&[lock], statements, asked_at).await,
            None => self.write_owner_locks(&[], statements, asked_at).await,
        }
    }

    pub(crate) async fn write_owner_locks(
        &self,
        locks: &[(&str, &str)],
        statements: &[(&str, Vec<Param>)],
        asked_at: Instant,
    ) -> Result<Vec<Vec<Row>>, Failure> {
        let typed: Vec<_> = statements
            .iter()
            .map(|(query, parameters)| (*query, owned_typed(parameters)))
            .collect();
        self.write_typed_steps(locks, &typed, Some(asked_at)).await
    }

    async fn transaction(
        &self,
        locks: &[(&str, &str)],
        query: &str,
        parameters: &[Value<'_>],
    ) -> Result<Vec<Row>, Failure> {
        let mut all = self.write_steps(locks, &[(query, parameters)]).await?;
        Ok(all.pop().unwrap_or_default())
    }

    /// Several statements in one transaction, under the same rules as `write`.
    /// Each keeps the rows of its `returning`, in the order given.
    pub(crate) async fn write_steps(
        &self,
        locks: &[(&str, &str)],
        statements: &[(&str, &[Value<'_>])],
    ) -> Result<Vec<Vec<Row>>, Failure> {
        let typed: Vec<_> = statements
            .iter()
            .map(|(query, parameters)| (*query, typed(parameters)))
            .collect();
        self.write_typed_steps(locks, &typed, None).await
    }

    /// Runs typed statements in one transaction: the one place that decides
    /// when `COMMIT` is sent and what an uncertain answer means.
    async fn write_typed_steps(
        &self,
        locks: &[(&str, &str)],
        statements: &[TypedStatement<'_>],
        asked_at: Option<Instant>,
    ) -> Result<Vec<Vec<Row>>, Failure> {
        let started = Instant::now();
        let owner_wait = asked_at.is_some();
        let total = asked_at.unwrap_or(started) + OWNED_TIMEOUT + COMMIT_TIMEOUT;
        let connect_by = if owner_wait {
            total
        } else {
            started + OWNED_TIMEOUT
        };
        let mut open = Open(Some(self.connection(connect_by).await?));
        let client = open.0.as_ref().ok_or("no connection")?;
        if owner_wait && Instant::now() >= total {
            return Err(PoolWait.into());
        }
        let statement_by = if owner_wait {
            (Instant::now() + OWNED_TIMEOUT).min(total)
        } else {
            started + OWNED_TIMEOUT
        };
        let ran = timeout_at(statement_by, async {
            // Send the transaction opening, its locks and every statement at
            // once: Postgres runs them in order on this connection, and one
            // round trip replaces one per statement. Nothing is committed until
            // every answer is in.
            let mut sent: Vec<Sent<'_, PendingRowsResult>> =
                Vec::with_capacity(1 + locks.len() + statements.len());
            sent.push(Box::pin(async {
                client
                    .batch_execute(if owner_wait { BEGIN_OWNER } else { BEGIN })
                    .await
                    .map(|_| Vec::new())
            }));
            for &(lock, name) in locks {
                sent.push(Box::pin(async move {
                    client
                        .execute_typed(lock, &[(&name, Type::TEXT)])
                        .await
                        .map(|_| Vec::new())
                }));
            }
            for (query, parameters) in statements {
                sent.push(Box::pin(async move {
                    client.query_typed(query, parameters).await
                }));
            }
            let mut answers = all_ready(sent).await.into_iter();
            if let Some(answer) = answers.next() {
                answer?;
            }
            for _ in locks {
                if let Some(answer) = answers.next() {
                    answer?;
                }
            }
            let mut results = Vec::with_capacity(statements.len());
            for answer in answers {
                results.push(answer?);
            }
            Ok::<_, tokio_postgres::Error>(results)
        })
        .await;
        let failure: Failure = match ran {
            Ok(Ok(rows)) => {
                let commit_wait = if owner_wait {
                    total
                        .saturating_duration_since(Instant::now())
                        .min(COMMIT_TIMEOUT)
                } else {
                    COMMIT_TIMEOUT
                };
                if commit_wait.is_zero() {
                    return Err("no answer in time".into());
                }
                match timeout(commit_wait, client.batch_execute("commit")).await {
                    Ok(Ok(())) => {
                        drop(open.0.take());
                        return Ok(rows);
                    }
                    Ok(Err(error)) if error.as_db_error().is_some() => error.into(),
                    Ok(Err(_)) => CommitUncertain.into(),
                    Err(_) => CommitUncertain.into(),
                }
            }
            Ok(Err(error)) => error.into(),
            Err(_) => "no answer in time".into(),
        };
        Err(failure)
    }
}

/// Polls every future to completion in order, sending all requests at once.
async fn all_ready<T>(mut futures: Vec<Pin<Box<dyn Future<Output = T> + Send + '_>>>) -> Vec<T> {
    let mut ready: Vec<Option<T>> = futures.iter().map(|_| None).collect();
    let mut left = futures.len();
    if left == 0 {
        return Vec::new();
    }
    std::future::poll_fn(|cx: &mut Context<'_>| {
        for (slot, future) in ready.iter_mut().zip(futures.iter_mut()) {
            if slot.is_none()
                && let Poll::Ready(value) = future.as_mut().poll(cx)
            {
                *slot = Some(value);
                left -= 1;
            }
        }
        if left == 0 {
            Poll::Ready(())
        } else {
            Poll::Pending
        }
    })
    .await;
    ready
        .into_iter()
        .map(|value| value.expect("every future completed"))
        .collect()
}

/// A connection whose transaction may still be open. Dropped with it, also when
/// the request is given up midway, it is closed, not returned to the pool.
struct Open(Option<Object>);

impl Drop for Open {
    fn drop(&mut self) {
        if let Some(client) = self.0.take() {
            drop(Object::take(client));
        }
    }
}

type TypedParameter<'a> = &'a (dyn ToSql + Sync);
type TypedStatement<'a> = (&'a str, Vec<(TypedParameter<'a>, Type)>);
type Sent<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;
type PendingRowsResult = Result<Vec<Row>, tokio_postgres::Error>;

fn typed<'a>(parameters: &'a [Value<'_>]) -> Vec<(&'a (dyn ToSql + Sync), Type)> {
    parameters
        .iter()
        .map(|value| match value {
            Value::Text(text) => (text as &(dyn ToSql + Sync), Type::TEXT),
            Value::Bigint(number) => (number as &(dyn ToSql + Sync), Type::INT8),
            Value::Bool(value) => (value as &(dyn ToSql + Sync), Type::BOOL),
            Value::Nullable(text) => (text as &(dyn ToSql + Sync), Type::TEXT),
        })
        .collect()
}

fn owned_typed(parameters: &[Param]) -> Vec<(&(dyn ToSql + Sync), Type)> {
    parameters
        .iter()
        .map(|value| match value {
            Param::Text(text) => (text as &(dyn ToSql + Sync), Type::TEXT),
            Param::Bigint(number) => (number as &(dyn ToSql + Sync), Type::INT8),
            Param::Integer(number) => (number as &(dyn ToSql + Sync), Type::INT4),
            Param::Double(number) => (number as &(dyn ToSql + Sync), Type::FLOAT8),
            Param::Bool(value) => (value as &(dyn ToSql + Sync), Type::BOOL),
            Param::NullableText(text) => (text as &(dyn ToSql + Sync), Type::TEXT),
            Param::NullableBigint(number) => (number as &(dyn ToSql + Sync), Type::INT8),
            Param::NullableDouble(number) => (number as &(dyn ToSql + Sync), Type::FLOAT8),
            Param::NullableBool(value) => (value as &(dyn ToSql + Sync), Type::BOOL),
            Param::TextArray(values) => (values as &(dyn ToSql + Sync), Type::TEXT_ARRAY),
            Param::NullableTextArray(values) => (values as &(dyn ToSql + Sync), Type::TEXT_ARRAY),
            Param::BigintArray(values) => (values as &(dyn ToSql + Sync), Type::INT8_ARRAY),
            Param::DoubleArray(values) => (values as &(dyn ToSql + Sync), Type::FLOAT8_ARRAY),
            Param::NullableDoubleArray(values) => {
                (values as &(dyn ToSql + Sync), Type::FLOAT8_ARRAY)
            }
            Param::NullableBoolArray(values) => (values as &(dyn ToSql + Sync), Type::BOOL_ARRAY),
        })
        .collect()
}

/// node-postgres verifies the certificate under every `sslmode` that asks for
/// TLS, reads `PGSSLMODE` when the address has none, and uses no TLS without
/// either. rustls always verifies, but tokio-postgres does not know the
/// `verify-` names, and tries TLS unasked.
pub(crate) fn connection(url: &str, ssl_mode: Option<&str>) -> Result<Config, Failure> {
    let known = url
        .replace("sslmode=verify-ca", "sslmode=require")
        .replace("sslmode=verify-full", "sslmode=require");
    let mut config: Config = known.parse()?;
    let asked =
        known.contains("sslmode=") || config.get_ssl_negotiation() == SslNegotiation::Direct;
    if !asked {
        config.ssl_mode(match ssl_mode {
            None | Some("disable") => SslMode::Disable,
            Some("prefer" | "require" | "verify-ca" | "verify-full") => SslMode::Require,
            Some(other) => return Err(format!("PGSSLMODE={other} is not supported").into()),
        });
    } else if config.get_ssl_mode() == SslMode::Prefer {
        config.ssl_mode(SslMode::Require);
    }
    Ok(config)
}

/// The error and its causes. Not as `{:?}` writes them: Postgres may add what it
/// was asked for, and that is someone's session.
pub(crate) fn reasons(error: &(dyn Error + 'static)) -> String {
    let causes = successors(Some(error), |&error| error.source());
    let causes: Vec<_> = causes.map(ToString::to_string).collect();
    causes.join(": ")
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use super::*;
    use tokio::{
        io::{AsyncReadExt, AsyncWriteExt},
        net::TcpListener,
        time::sleep,
    };

    fn message(tag: u8, body: &[u8]) -> Vec<u8> {
        let mut out = vec![tag];
        out.extend(((body.len() + 4) as u32).to_be_bytes());
        out.extend(body);
        out
    }

    fn ready(status: u8) -> Vec<u8> {
        message(b'Z', &[status])
    }

    /// Replies to one frontend message as Postgres does, enough for a prepared
    /// statement and its execution. Returns the reply bytes and whether the
    /// connection should stay open.
    async fn answer(
        tag: u8,
        body: &[u8],
        answers: Duration,
        open: &mut bool,
        kept: &mut bool,
    ) -> (Vec<u8>, bool) {
        let mut out = Vec::new();
        match tag {
            b'P' => out.extend(message(b'1', &[])),
            b'D' => {
                if body.first() == Some(&b'S') {
                    out.extend(message(b't', &[0, 0]));
                }
                out.extend(message(b'n', &[]));
            }
            b'B' => out.extend(message(b'2', &[])),
            b'E' => {
                sleep(answers).await;
                out.extend(message(b'C', b"SEL\x45CT 0\0"));
            }
            b'Q' => {
                if body.starts_with(b"commit") {
                    *kept = true;
                    *open = false;
                    out.extend(message(b'C', b"COMMIT\0"));
                } else if body.starts_with(b"begin") {
                    *open = true;
                    out.extend(message(b'C', b"BEGIN\0"));
                } else {
                    out.extend(message(b'C', b"SEL\x45CT 0\0"));
                }
                out.extend(ready(if *open { b'T' } else { b'I' }));
            }
            b'S' => out.extend(ready(if *open { b'T' } else { b'I' })),
            b'X' => return (out, false),
            _ => {}
        }
        (out, true)
    }

    /// A Postgres that takes `opens` to let someone in, then `answers` to find
    /// nothing for each query.
    async fn slow_postgres(opens: Duration, answers: Duration) -> Result<Database, Failure> {
        let listener = TcpListener::bind("127.0.0.1:0").await?;
        let url = format!("postgres://u@{}/db", listener.local_addr()?);
        tokio::spawn(async move {
            while let Ok((mut client, _)) = listener.accept().await {
                tokio::spawn(async move {
                    let mut asked = [0; 1024];
                    let _ = client.read(&mut asked).await?;
                    sleep(opens).await;
                    client.write_all(b"R\0\0\0\x08\0\0\0\0Z\0\0\0\x05I").await?;
                    let (mut open, mut kept) = (false, false);
                    while let Ok(tag) = client.read_u8().await {
                        let len = client.read_u32().await? as usize;
                        let mut body = vec![0; len.saturating_sub(4)];
                        client.read_exact(&mut body).await?;
                        let (out, stay) = answer(tag, &body, answers, &mut open, &mut kept).await;
                        if !out.is_empty() {
                            let _ = client.write_all(&out).await;
                        }
                        if !stay {
                            break;
                        }
                    }
                    Ok::<_, std::io::Error>(())
                });
            }
        });
        Database::new(&url, None)
    }

    #[tokio::test]
    async fn a_connection_slow_to_open_serves_the_next_request() -> Result<(), Failure> {
        let database = slow_postgres(TIMEOUT * 3 / 2, Duration::ZERO).await?;
        assert!(database.rows("", &[]).await.is_err());
        sleep(TIMEOUT).await;
        assert!(database.rows("", &[]).await?.is_empty());
        Ok(())
    }

    #[tokio::test]
    async fn a_connection_open_just_in_time_serves_the_next_request() -> Result<(), Failure> {
        let database = slow_postgres(TIMEOUT * 2 / 5, TIMEOUT * 2 / 3).await?;
        assert!(database.rows("", &[]).await.is_err());
        assert!(database.rows("", &[]).await?.is_empty());
        Ok(())
    }

    #[tokio::test]
    async fn a_new_connection_that_never_answers_is_kept_only_once() -> Result<(), Failure> {
        let database = slow_postgres(Duration::ZERO, OWNED_TIMEOUT).await?;
        assert!(database.rows("", &[]).await.is_err());
        assert_eq!(database.0.status().size, 1);
        assert!(database.rows("", &[]).await.is_err());
        assert_eq!(database.0.status().size, 0);
        Ok(())
    }

    /// The second half waits for the first, and has too little time left to tell
    /// a dead connection from a slow one: kept, dead ones would never leave.
    #[tokio::test]
    async fn a_used_connection_that_came_late_is_closed() -> Result<(), Failure> {
        let database = Arc::new(slow_postgres(Duration::ZERO, TIMEOUT * 3 / 5).await?);
        let reads: Vec<_> = (0..CONNECTIONS * 2)
            .map(|_| {
                let database = Arc::clone(&database);
                tokio::spawn(async move { database.rows("", &[]).await.is_ok() })
            })
            .collect();
        let mut answered = 0;
        for read in reads {
            answered += usize::from(read.await?);
        }
        assert_eq!(answered, CONNECTIONS);
        assert_eq!(database.0.status().size, 0);
        Ok(())
    }

    /// More of them than there are connections, each longer than Node would be
    /// waited for.
    #[tokio::test]
    async fn a_read_only_this_server_answers_waits_for_its_turn() -> Result<(), Failure> {
        let database = Arc::new(slow_postgres(Duration::ZERO, TIMEOUT * 3 / 2).await?);
        let reads: Vec<_> = (0..CONNECTIONS * 3)
            .map(|_| {
                let database = Arc::clone(&database);
                tokio::spawn(async move { database.owned_rows("", &[]).await })
            })
            .collect();
        for read in reads {
            assert!(read.await??.is_empty());
        }
        Ok(())
    }

    /// A Postgres whose statement outlasts the wait, as behind a locked row. It
    /// keeps what Postgres would: a statement outside a transaction once it has
    /// run, one inside only on `COMMIT`.
    #[tokio::test]
    async fn a_write_given_up_on_is_not_committed() -> Result<(), Failure> {
        let listener = TcpListener::bind("127.0.0.1:0").await?;
        let url = format!("postgres://u@{}/db", listener.local_addr()?);
        let postgres = tokio::spawn(async move {
            let (mut client, _) = listener.accept().await?;
            let _ = client.read(&mut [0; 1024]).await?;
            client.write_all(b"R\0\0\0\x08\0\0\0\0Z\0\0\0\x05I").await?;
            let (mut open, mut kept) = (false, false);
            while let Ok(tag) = client.read_u8().await {
                let len = client.read_u32().await? as usize;
                let mut body = vec![0; len.saturating_sub(4)];
                client.read_exact(&mut body).await?;
                // A statement inside the transaction outlasts the client's wait;
                // only an explicit commit keeps anything.
                let answers = if tag == b'E' {
                    OWNED_TIMEOUT + TIMEOUT
                } else {
                    Duration::ZERO
                };
                let (out, stay) = answer(tag, &body, answers, &mut open, &mut kept).await;
                // The client may have left: what it sent before still counts.
                let _ = client.write_all(&out).await;
                if !stay {
                    break;
                }
            }
            Ok::<_, std::io::Error>(kept)
        });
        let database = Database::new(&url, None)?;
        assert!(database.write("truncate t", &[]).await.is_err());
        assert!(!postgres.await??);
        Ok(())
    }

    /// As when Node stops waiting: the future is dropped midway.
    #[tokio::test]
    async fn a_write_dropped_midway_closes_its_connection() -> Result<(), Failure> {
        let listener = TcpListener::bind("127.0.0.1:0").await?;
        let url = format!("postgres://u@{}/db", listener.local_addr()?);
        tokio::spawn(async move {
            let (mut client, _) = listener.accept().await?;
            let mut asked = [0; 1024];
            let _ = client.read(&mut asked).await?;
            client.write_all(b"R\0\0\0\x08\0\0\0\0Z\0\0\0\x05I").await?;
            while client.read(&mut asked).await? > 0 {}
            Ok::<_, std::io::Error>(())
        });
        let database = Database::new(&url, None)?;
        assert!(timeout(TIMEOUT, database.write("", &[])).await.is_err());
        assert_eq!(database.0.status().size, 0);
        Ok(())
    }

    #[test]
    fn tls_is_required_when_asked_for_and_not_tried_otherwise() -> Result<(), Failure> {
        let mode_with = |query: &str, variable: Option<&str>| {
            connection(&format!("postgres://u:p@host/db{query}"), variable)
                .map(|config| config.get_ssl_mode())
        };
        let mode = |query: &str| mode_with(query, None);
        assert_eq!(mode("")?, SslMode::Disable);
        assert_eq!(mode("?sslmode=disable")?, SslMode::Disable);
        for asked in ["prefer", "require", "verify-ca", "verify-full"] {
            let query = format!("?sslmode={asked}");
            assert_eq!(mode(&query)?, SslMode::Require, "{asked}");
            assert_eq!(mode_with("", Some(asked))?, SslMode::Require, "{asked}");
        }
        assert!(mode("?sslmode=no-verify").is_err());

        assert_eq!(mode_with("", Some("disable"))?, SslMode::Disable);
        assert!(mode_with("", Some("no-verify")).is_err());
        assert_eq!(
            mode_with("?sslmode=disable", Some("require"))?,
            SslMode::Disable
        );
        assert_eq!(
            mode_with("?sslmode=require", Some("disable"))?,
            SslMode::Require
        );
        Ok(())
    }
}
