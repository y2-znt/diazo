//! The durable run engine of automations, owned by Rust (ADR 0019):
//! `runAutomation`, `advanceRun`, leases, approval receipts and workflow
//! ticks. Side effects that still belong to Node (resident tasks, Meta pulls,
//! Slack and Linear actions, canvas frames) travel over `/internal/automations`.

use std::collections::HashSet;

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio_postgres::Row;

use crate::{
    automation_rules::{Step, Trigger, incomplete_reason, role_name, slice_js, steps_from_value},
    automations::{Automations, Run},
    database::{Param, reasons},
    session::now_ms,
};

const RUN_GET: &str = include_str!("../queries/automation_run_get.sql");
const RUN_CLAIM: &str = include_str!("../queries/automation_run_claim.sql");
const RUN_LOCK: &str = include_str!("../queries/automation_run_lock.sql");
const RUN_ACTIVE: &str = include_str!("../queries/automation_run_active.sql");
const RUN_CREATE: &str = include_str!("../queries/automation_run_create.sql");
const RUN_UPDATE: &str = include_str!("../queries/automation_run_update.sql");
const RUN_RELEASE: &str = include_str!("../queries/automation_run_release.sql");
const RUN_PRUNE: &str = include_str!("../queries/automation_run_prune.sql");
const RUN_TASK: &str = include_str!("../queries/automation_run_task.sql");
const BANNED: &str = include_str!("../queries/automation_run_banned.sql");
const RECEIPTS: &str = include_str!("../queries/automation_approval_receipts.sql");
const RECEIPT_INSERT: &str = include_str!("../queries/automation_approval_insert.sql");
const RUNS_ACTIVE_DELETE: &str = include_str!("../queries/automation_runs_active_for_delete.sql");
const RUNS_DELETE: &str = include_str!("../queries/automation_runs_delete.sql");
const APPROVALS_DELETE: &str = include_str!("../queries/automation_approvals_delete.sql");
const WORKFLOWS_TICK: &str = include_str!("../queries/automation_workflows_tick.sql");
const RUNS_RUNNING: &str = include_str!("../queries/automation_runs_running.sql");
const RUN_CORRUPT: &str = include_str!("../queries/automation_run_corrupt.sql");

const LEASE_MS: i64 = 300_000;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ApprovedSource {
    id: String,
    canvas_id: String,
    name: String,
    approval: Value,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RunState {
    steps: Vec<Step>,
    sources: Vec<ApprovedSource>,
    step_index: usize,
    summaries: Vec<String>,
    links: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    task_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    dispatching: Option<bool>,
}

struct EngineError {
    message: String,
    failure: Option<String>,
    /// Node was away and nothing was lost: the next tick tries again.
    retry: bool,
}

impl EngineError {
    fn new(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
            failure: None,
            retry: false,
        }
    }
}

impl From<crate::database::Failure> for EngineError {
    fn from(error: crate::database::Failure) -> Self {
        Self::new(reasons(&*error))
    }
}

impl From<tokio_postgres::Error> for EngineError {
    fn from(error: tokio_postgres::Error) -> Self {
        Self::new(error.to_string())
    }
}

impl From<serde_json::Error> for EngineError {
    fn from(error: serde_json::Error) -> Self {
        Self::new(error.to_string())
    }
}

#[derive(Clone)]
struct RunRow {
    id: String,
    automation_id: String,
    ended_at: Option<i64>,
    status: String,
    summary: Option<String>,
    error: Option<String>,
    failure: Option<String>,
    state: Option<RunState>,
    lease_until: i64,
}

fn run_row_of(row: &Row) -> Result<RunRow, crate::database::Failure> {
    let state: Option<String> = row.try_get("state")?;
    let state = state
        .as_deref()
        .map(serde_json::from_str::<RunState>)
        .transpose()?;
    Ok(RunRow {
        id: row.try_get("id")?,
        automation_id: row.try_get("automation_id")?,
        ended_at: row.try_get("ended_at")?,
        status: row.try_get("status")?,
        summary: row.try_get("summary")?,
        error: row.try_get("error")?,
        failure: row.try_get("failure")?,
        state,
        lease_until: row.try_get("lease_until")?,
    })
}

struct AutomationForRun {
    owner_id: String,
    name: String,
    enabled: bool,
}

impl Automations {
    pub(crate) async fn tick_workflows(&self) -> Result<(), crate::database::Failure> {
        let rows = self.database.owned_rows(WORKFLOWS_TICK, &[]).await?;
        for row in rows {
            let id: String = row.try_get("id")?;
            self.enqueue_workflow(id);
        }
        Ok(())
    }

    fn enqueue_workflow(&self, id: String) {
        let this = self.clone();
        tokio::spawn(async move {
            {
                let mut jobs = this.jobs.lock().await;
                if !jobs.insert(id.clone()) {
                    return;
                }
            }
            let Ok(_permit) = this.permits.acquire().await else {
                return;
            };
            if let Err(error) = this.run_workflow(&id).await {
                eprintln!(
                    "[automations] workflow job failed for {id}: {}",
                    reasons(&*error)
                );
            }
            this.jobs.lock().await.remove(&id);
        });
    }

    async fn run_workflow(&self, id: &str) -> Result<(), crate::database::Failure> {
        let rows = self.database.owned_rows(RUNS_RUNNING, &[id]).await?;
        for row in rows {
            let run_id: String = row.try_get("id")?;
            if let Err(error) = self.advance_run(&run_id).await {
                eprintln!(
                    "[automations] advance failed for {run_id}: {}",
                    reasons(&*error)
                );
            }
        }
        let _ = self.run_automation(id, false, true).await?;
        Ok(())
    }

    async fn bridge(&self, action: &str, body: &Value) -> Result<Value, EngineError> {
        match self.node.automation_bridge(action, body).await {
            Ok(Ok(value)) => Ok(value),
            Ok(Err(error)) => Err(EngineError {
                message: error.error,
                failure: error.failure,
                retry: false,
            }),
            // A pull or a message may have gone out: those are never replayed.
            Err(error) => Err(EngineError {
                message: format!("Node did not answer: {}", reasons(&*error)),
                failure: None,
                retry: !matches!(action, "pull" | "action"),
            }),
        }
    }

    pub(crate) async fn run_automation(
        &self,
        id: &str,
        scheduled: bool,
        approved: bool,
    ) -> Result<Option<Run>, crate::database::Failure> {
        let database = self.database.clone();
        let node = self.node.clone();
        let automation_id = id.to_owned();
        let created = database
            .owned_transaction(move |tx| {
                Box::pin(async move {
                    let rows = tx
                        .query(RUN_LOCK, &[Param::Text(automation_id.clone())])
                        .await?;
                    let Some(row) = rows.first() else {
                        return Ok(None);
                    };
                    let enabled: bool = row.try_get("enabled")?;
                    if !enabled {
                        return Ok(None);
                    }
                    let active = tx
                        .query(RUN_ACTIVE, &[Param::Text(automation_id.clone())])
                        .await?;
                    if !active.is_empty() {
                        return Ok(None);
                    }
                    let trigger_text: String = row.try_get("trigger")?;
                    let trigger = Trigger::from_value(
                        &serde_json::from_str::<Value>(&trigger_text).unwrap_or(Value::Null),
                    )
                    .unwrap_or(Trigger::Schedule);
                    if scheduled && trigger != Trigger::Schedule {
                        return Ok(None);
                    }
                    let steps_text: String = row.try_get("steps")?;
                    let steps = steps_from_value(
                        &serde_json::from_str::<Value>(&steps_text).unwrap_or(Value::Null),
                    );
                    let owner_id: String = row.try_get("owner_id")?;
                    let approval_since: i64 = row.try_get("approval_since")?;
                    let mut sources = Vec::new();
                    if let Trigger::Approval { canvas_id } = &trigger {
                        if incomplete_reason(&steps, Some(&trigger)).is_some() {
                            return Ok(None);
                        }
                        let snapshot = match node
                            .automation_bridge(
                                "approval-sources",
                                &json!({
                                    "ownerId": owner_id,
                                    "canvasId": canvas_id,
                                    "since": approval_since,
                                    "approvedOnly": approved,
                                }),
                            )
                            .await
                        {
                            Ok(Ok(value)) => value,
                            Ok(Err(_)) => return Ok(None),
                            Err(error) => {
                                eprintln!("approval sources not read: {}", reasons(&*error));
                                return Ok(None);
                            }
                        };
                        if !snapshot["available"].as_bool().unwrap_or(false) {
                            return Ok(None);
                        }
                        let frames: Vec<ApprovedSource> =
                            serde_json::from_value(snapshot["sources"].clone()).unwrap_or_default();
                        let receipt_rows = tx
                            .query(RECEIPTS, &[Param::Text(automation_id.clone())])
                            .await?;
                        let mut handled = HashSet::new();
                        for receipt in &receipt_rows {
                            let frame_id: String = receipt.try_get("frame_id")?;
                            let approved_at: i64 = receipt.try_get("approved_at")?;
                            handled.insert(format!("{frame_id}:{approved_at}"));
                        }
                        for source in frames {
                            let approved_at = source
                                .approval
                                .get("approvedAt")
                                .and_then(Value::as_i64)
                                .unwrap_or(0);
                            if handled.contains(&format!("{}:{approved_at}", source.id)) {
                                continue;
                            }
                            let inserted = tx
                                .query(
                                    RECEIPT_INSERT,
                                    &[
                                        Param::Text(automation_id.clone()),
                                        Param::Text(source.id.clone()),
                                        Param::Bigint(approved_at),
                                    ],
                                )
                                .await?;
                            if !inserted.is_empty() {
                                sources.push(source);
                                if sources.len() >= 10 {
                                    break;
                                }
                            }
                        }
                        if sources.is_empty() {
                            return Ok(None);
                        }
                    } else if approved {
                        return Ok(None);
                    }
                    let now = now_ms();
                    let state = RunState {
                        steps: steps.clone(),
                        sources,
                        step_index: 0,
                        summaries: Vec::new(),
                        links: Vec::new(),
                        task_id: None,
                        dispatching: None,
                    };
                    let state_text = serde_json::to_string(&state)?;
                    let run_id = random_id()?;
                    let canvas_id = steps
                        .first()
                        .map(|step| step.canvas_id().to_owned())
                        .filter(|canvas| !canvas.is_empty());
                    let created = tx
                        .query(
                            RUN_CREATE,
                            &[
                                Param::Text(run_id.clone()),
                                Param::Text(automation_id.clone()),
                                Param::Bigint(now),
                                Param::NullableText(canvas_id.clone()),
                                Param::Text(state_text),
                            ],
                        )
                        .await?;
                    if created.is_empty() {
                        return Ok(None);
                    }
                    Ok(Some(RunRow {
                        id: run_id,
                        automation_id: automation_id.clone(),
                        ended_at: None,
                        status: "running".to_owned(),
                        summary: None,
                        error: None,
                        failure: None,
                        state: Some(state),
                        lease_until: 0,
                    }))
                })
            })
            .await?;
        let Some(run) = created else {
            return Ok(None);
        };
        // The run exists: an error here must not give its occurrence back.
        if let Err(error) = self.advance_run(&run.id).await {
            eprintln!("[automations] run {} waits: {}", run.id, reasons(&*error));
        }
        if scheduled {
            return Ok(None);
        }
        let rows = self.database.owned_rows(RUN_GET, &[&run.id]).await?;
        rows.first().map(crate::automations::run_of).transpose()
    }

    pub(crate) async fn delete_automation(
        &self,
        owner: &str,
        id: &str,
    ) -> Result<bool, crate::database::Failure> {
        let database = self.database.clone();
        let owner = owner.to_owned();
        let automation_id = id.to_owned();
        let states = database
            .owned_transaction(move |tx| {
                Box::pin(async move {
                    let gone = tx
                        .query(
                            include_str!("../queries/automation_delete.sql"),
                            &[
                                Param::Text(automation_id.clone()),
                                Param::Text(owner.clone()),
                            ],
                        )
                        .await?;
                    if gone.is_empty() {
                        return Ok(None);
                    }
                    let active = tx
                        .query(
                            RUNS_ACTIVE_DELETE,
                            &[Param::Text(automation_id.clone()), Param::Bigint(now_ms())],
                        )
                        .await?;
                    let states: Vec<String> = active
                        .iter()
                        .filter_map(|row| row.try_get::<_, String>("state").ok())
                        .collect();
                    tx.execute(RUNS_DELETE, &[Param::Text(automation_id.clone())])
                        .await?;
                    tx.execute(APPROVALS_DELETE, &[Param::Text(automation_id.clone())])
                        .await?;
                    Ok(Some(states))
                })
            })
            .await?;
        let Some(states) = states else {
            return Ok(false);
        };
        let mut cards = Vec::new();
        for text in states {
            let Ok(state) = serde_json::from_str::<RunState>(&text) else {
                continue;
            };
            let Some(task_id) = state.task_id else {
                continue;
            };
            let Some(step) = state.steps.get(state.step_index) else {
                continue;
            };
            cards.push(json!({
                "canvasId": step.canvas_id(),
                "taskId": task_id,
                "reason": "The automation was deleted",
            }));
        }
        if !cards.is_empty()
            && let Err(error) = self
                .node
                .automation_fail_cards(&json!({ "cards": cards }))
                .await
        {
            eprintln!(
                "[automations] deleted cards not failed for {id}: {}",
                reasons(&*error)
            );
        }
        Ok(true)
    }

    async fn save_run(
        &self,
        run: &mut RunRow,
        lease: i64,
    ) -> Result<bool, crate::database::Failure> {
        let state = match &run.state {
            Some(state) => Some(
                serde_json::to_string(state)
                    .map_err(|error| -> crate::database::Failure { error.into() })?,
            ),
            None => None,
        };
        let rows = self
            .database
            .write_owned_steps(&[(
                RUN_UPDATE,
                vec![
                    Param::Text(run.id.clone()),
                    Param::NullableText(state),
                    Param::NullableText(run.summary.clone()),
                    Param::Text(run.status.clone()),
                    Param::NullableText(run.error.clone()),
                    Param::NullableText(run.failure.clone()),
                    Param::NullableBigint(run.ended_at),
                    Param::Bigint(run.lease_until),
                    Param::Bigint(lease),
                ],
            )])
            .await?;
        Ok(rows.first().is_some_and(|rows| !rows.is_empty()))
    }

    async fn release_run(&self, id: &str, lease: i64) -> Result<(), crate::database::Failure> {
        self.database
            .write_owned_steps(&[(
                RUN_RELEASE,
                vec![Param::Text(id.to_owned()), Param::Bigint(lease)],
            )])
            .await?;
        Ok(())
    }

    async fn prune_runs(&self, automation_id: &str) -> Result<(), crate::database::Failure> {
        self.database
            .write_owned_steps(&[(RUN_PRUNE, vec![Param::Text(automation_id.to_owned())])])
            .await?;
        Ok(())
    }

    async fn advance_run(&self, id: &str) -> Result<(), crate::database::Failure> {
        let now = now_ms();
        let claimed = self
            .database
            .write_owned_steps(&[(
                RUN_CLAIM,
                vec![
                    Param::Text(id.to_owned()),
                    Param::Bigint(now + LEASE_MS),
                    Param::Bigint(now),
                ],
            )])
            .await?;
        let Some(row) = claimed.first().and_then(|rows| rows.first()) else {
            return Ok(());
        };
        let mut run = match run_row_of(row) {
            Ok(run) => run,
            Err(error) => {
                let message = format!("The workflow state could not be read: {}", reasons(&*error));
                let _ = self
                    .database
                    .write_owned_steps(&[(
                        RUN_CORRUPT,
                        vec![
                            Param::Text(id.to_owned()),
                            Param::Bigint(now_ms()),
                            Param::Text(message),
                        ],
                    )])
                    .await;
                return Ok(());
            }
        };
        let lease = run.lease_until;
        if run.state.is_none() {
            self.release_run(id, lease).await?;
            return Ok(());
        }
        if let Err(error) = self.advance_claimed(&mut run, lease).await {
            if error.retry {
                eprintln!("[automations] run {id} waits: {}", error.message);
                self.release_run(id, lease).await?;
                return Ok(());
            }
            if let Some(state) = &run.state
                && let Some(task_id) = &state.task_id
                && let Some(step) = state.steps.get(state.step_index)
            {
                let _ = self
                    .node
                    .automation_fail_cards(&json!({
                        "cards": [{
                            "canvasId": step.canvas_id(),
                            "taskId": task_id,
                            "reason": "The automation stopped",
                        }]
                    }))
                    .await;
            }
            run.status = "failed".to_owned();
            run.ended_at = Some(now_ms());
            run.error = Some(error.message);
            run.failure = error.failure;
            let _ = self.save_run(&mut run, lease).await;
            let _ = self.prune_runs(&run.automation_id).await;
        }
        self.release_run(id, lease).await?;
        Ok(())
    }

    async fn save_with(
        &self,
        run: &mut RunRow,
        state: &RunState,
        lease: i64,
    ) -> Result<bool, crate::database::Failure> {
        run.state = Some(state.clone());
        self.save_run(run, lease).await
    }

    async fn advance_claimed(&self, run: &mut RunRow, lease: i64) -> Result<(), EngineError> {
        let mut state = run
            .state
            .clone()
            .ok_or_else(|| EngineError::new("no run state"))?;
        let automation_rows = self
            .database
            .owned_rows(
                include_str!("../queries/automation_run_automation.sql"),
                &[&run.automation_id],
            )
            .await?;
        let Some(auto_row) = automation_rows.first() else {
            return Err(EngineError::new("The automation was turned off or deleted"));
        };
        let automation = automation_of_run(auto_row)?;
        if !automation.enabled {
            return Err(EngineError::new("The automation was turned off or deleted"));
        }
        let banned_rows = self
            .database
            .owned_rows(BANNED, &[&automation.owner_id])
            .await?;
        let banned = banned_rows
            .first()
            .map(|row| row.try_get::<_, bool>("banned"))
            .transpose()?
            .unwrap_or(true);
        if banned {
            return Err(EngineError::new(
                "The automation owner’s account is suspended",
            ));
        }
        if let Some(incomplete) = incomplete_reason(&state.steps, None) {
            return Err(EngineError::new(incomplete));
        }
        for step in &state.steps {
            let canvas = step.canvas_id();
            if !canvas.is_empty() && !self.canvas_allowed(&automation.owner_id, canvas).await? {
                return Err(EngineError::new("one of the canvases is not yours"));
            }
        }
        let current = self
            .bridge("sources-current", &json!({ "sources": state.sources }))
            .await?;
        if !current["current"].as_bool().unwrap_or(false) {
            return Err(EngineError::new(
                "An approved source changed or returned to draft. Review and approve it again.",
            ));
        }
        if state.dispatching == Some(true) {
            let step = state.steps.get(state.step_index).cloned();
            if let Some(step @ Step::Agent { .. }) = step {
                let task_id = task_id_for(run, &state);
                let status = agent_status(&state, &step);
                let payload = agent_payload(&automation, &step, &task_id, &status);
                self.bridge("agent-task", &payload).await?;
                state.task_id = Some(task_id);
                state.dispatching = Some(false);
                run.summary = Some(format!("Working on {}", agent_label(&step)));
                if !self.save_with(run, &state, lease).await? {
                    return Err(EngineError::new(
                        "The automation was stopped before dispatch",
                    ));
                }
                return Ok(());
            }
            return Err(EngineError::new(
                "This step was interrupted. Check its destination before starting a new run; it may already have completed.",
            ));
        }
        let step = state.steps.get(state.step_index).cloned();
        let Some(step) = step else {
            run.status = "ok".to_owned();
            run.ended_at = Some(now_ms());
            run.summary = Some(state.summaries.join(" · "));
            self.save_with(run, &state, lease).await?;
            return Ok(());
        };
        if let Some(task_id) = state.task_id.clone() {
            let task_rows = self.database.owned_rows(RUN_TASK, &[&task_id]).await?;
            let Some(task) = task_rows.first() else {
                return Err(EngineError::new("The workflow task was removed"));
            };
            let failed_at: Option<i64> = task.try_get("failed_at")?;
            if failed_at.is_some() {
                let reason: Option<String> = task.try_get("failure_reason")?;
                return Err(EngineError::new(
                    reason.unwrap_or_else(|| "The design task failed".to_owned()),
                ));
            }
            let ended_at: Option<i64> = task.try_get("ended_at")?;
            if ended_at.is_none() {
                let started_at: i64 = task.try_get("started_at")?;
                if now_ms() - started_at > 3_600_000 {
                    return Err(EngineError::new("The design task timed out after one hour"));
                }
                return Ok(());
            }
            let label = match &step {
                Step::Agent { title, roles, .. } => {
                    if title.is_empty() {
                        role_name(roles.first().map(String::as_str)).to_owned()
                    } else {
                        title.clone()
                    }
                }
                _ => "design task".to_owned(),
            };
            state.summaries.push(format!("Completed {label}"));
            let frame_ids: Option<String> = task.try_get("frame_ids")?;
            let ids: Vec<String> = frame_ids
                .unwrap_or_default()
                .split(',')
                .filter(|id| !id.is_empty())
                .map(str::to_owned)
                .collect();
            if !ids.is_empty() {
                let canvases = self
                    .bridge("frame-canvases", &json!({ "ids": ids }))
                    .await?;
                let canvas_ids = canvases["canvasIds"]
                    .as_array()
                    .cloned()
                    .unwrap_or_default();
                for (index, id) in ids.iter().enumerate() {
                    let canvas_id = canvas_ids.get(index).and_then(Value::as_str);
                    if canvas_id == Some(step.canvas_id()) && state.links.len() < 30 {
                        state.links.push(self.frame_url(step.canvas_id(), id));
                    }
                }
            }
            state.task_id = None;
        } else {
            state.dispatching = Some(true);
            if !self.save_with(run, &state, lease).await? {
                return Err(EngineError::new(
                    "The automation was stopped before dispatch",
                ));
            }
            match &step {
                Step::Agent { .. } => {
                    let task_id = task_id_for(run, &state);
                    let status = agent_status(&state, &step);
                    let payload = agent_payload(&automation, &step, &task_id, &status);
                    self.bridge("agent-task", &payload).await?;
                    state.task_id = Some(task_id);
                    state.dispatching = Some(false);
                    run.summary = Some(format!("Working on {}", agent_label(&step)));
                    if !self.save_with(run, &state, lease).await? {
                        return Err(EngineError::new("The automation was stopped"));
                    }
                    return Ok(());
                }
                Step::Pull {
                    account_id,
                    filter,
                    canvas_id,
                    ..
                } => {
                    let result = self
                        .bridge(
                            "pull",
                            &json!({
                                "ownerId": automation.owner_id,
                                "name": automation.name,
                                "step": {
                                    "id": step.id(),
                                    "type": "pull",
                                    "provider": "meta",
                                    "accountId": account_id,
                                    "filter": filter,
                                    "canvasId": canvas_id,
                                },
                            }),
                        )
                        .await?;
                    let summary = result["summary"]
                        .as_str()
                        .ok_or_else(|| EngineError::new("pull step returned no summary"))?;
                    state.summaries.push(summary.to_owned());
                    state.dispatching = Some(false);
                }
                _ => {
                    let context = self.run_context(&state, step.canvas_id());
                    let result = self
                        .bridge(
                            "action",
                            &json!({
                                "ownerId": automation.owner_id,
                                "context": context,
                                "step": step.to_value(),
                            }),
                        )
                        .await?;
                    if let Some(summary) = result["summary"].as_str() {
                        state.summaries.push(summary.to_owned());
                    }
                    if let Some(url) = result["url"].as_str() {
                        state.links.push(url.to_owned());
                    }
                    state.dispatching = Some(false);
                }
            }
        }
        state.step_index += 1;
        let done = state.step_index >= state.steps.len();
        run.summary = Some(state.summaries.join(" · "));
        run.status = if done {
            "ok".to_owned()
        } else {
            "running".to_owned()
        };
        run.ended_at = if done { Some(now_ms()) } else { None };
        self.save_with(run, &state, lease).await?;
        if done {
            let _ = self.prune_runs(&run.automation_id).await;
        }
        Ok(())
    }

    fn frame_url(&self, canvas_id: &str, frame_id: &str) -> String {
        format!(
            "{}/c/{}?frame={}",
            self.base_url,
            encode_uri_component(canvas_id),
            encode_uri_component(frame_id)
        )
    }

    fn run_context(&self, state: &RunState, canvas_id: &str) -> String {
        let mut lines = Vec::new();
        lines.push(if state.sources.is_empty() {
            "Design canvas:".to_owned()
        } else {
            "Approved designs:".to_owned()
        });
        for source in &state.sources {
            let name = slice_js(&source.name, 100);
            let approved_by = source
                .approval
                .get("approvedBy")
                .and_then(Value::as_str)
                .unwrap_or("");
            let approved_by = slice_js(approved_by, 100);
            lines.push(format!(
                "{name} — approved by {approved_by}\n{}",
                self.frame_url(&source.canvas_id, &source.id)
            ));
        }
        lines.push(format!(
            "{}/c/{}",
            self.base_url,
            encode_uri_component(canvas_id)
        ));
        if !state.links.is_empty() {
            lines.push("Workflow results:".to_owned());
            lines.extend(state.links.iter().cloned());
        }
        lines.join("\n")
    }
}

fn automation_of_run(row: &Row) -> Result<AutomationForRun, EngineError> {
    Ok(AutomationForRun {
        owner_id: row.try_get("owner_id")?,
        name: row.try_get("name")?,
        enabled: row.try_get("enabled")?,
    })
}

fn agent_label(step: &Step) -> &str {
    match step {
        Step::Agent { title, .. } if !title.is_empty() => title,
        _ => "agent task",
    }
}

fn task_id_for(run: &RunRow, state: &RunState) -> String {
    const LETTERS: &[u8; 64] = b"useandom-26T198340PX75pxJACKVERYMINDBUSHWOLF_GQZbfghjklqvwyzrict";
    let mut hasher = Sha256::new();
    hasher.update(format!("{}:{}", run.id, state.step_index).as_bytes());
    let digest = hasher.finalize();
    digest
        .iter()
        .take(8)
        .map(|byte| char::from(LETTERS[usize::from(byte % 64)]))
        .collect()
}

fn agent_status(state: &RunState, step: &Step) -> String {
    let Step::Agent { prompt, .. } = step else {
        return String::new();
    };
    let source_brief = if state.sources.is_empty() {
        String::new()
    } else {
        let mut text = String::from("Approved original source frames (IDs):\n");
        for source in &state.sources {
            let revision = source
                .approval
                .get("approvedFrameUpdatedAt")
                .and_then(Value::as_i64)
                .unwrap_or(0);
            text.push_str(&format!("{} (approved revision {revision})\n", source.id));
        }
        text.push_str("Read each original with inspect_frame and get_frame_html first. If its approval is no longer ready_for_dev, stop. Keep approved originals untouched. Create new draft frames; do not approve generated designs.\n\n");
        text
    };
    let earlier_results = if state.summaries.is_empty() && state.links.is_empty() {
        String::new()
    } else {
        let mut text = String::from("Earlier steps in this workflow:\n");
        for summary in &state.summaries {
            text.push_str(summary);
            text.push('\n');
        }
        for link in &state.links {
            text.push_str(link);
            text.push('\n');
        }
        text.push_str("Frame links above identify drafts produced or edited by earlier steps. Use these as inputs when the brief asks to extend, resize or localize earlier results. They are drafts and do not need approval to continue this workflow; only the original sources must remain approved.\n\n");
        text
    };
    format!("{source_brief}{earlier_results}{prompt}")
}

fn agent_payload(automation: &AutomationForRun, step: &Step, task_id: &str, status: &str) -> Value {
    let roles = match step {
        Step::Agent { roles, .. } => roles.clone(),
        _ => Vec::new(),
    };
    let canvas_id = step.canvas_id();
    json!({
        "taskId": task_id,
        "ownerId": automation.owner_id,
        "canvasId": canvas_id,
        "queuedBy": format!("Automation · {}", automation.name),
        "pipeline": roles,
        "status": status,
    })
}

fn random_id() -> Result<String, crate::database::Failure> {
    const LETTERS: &[u8; 64] = b"useandom-26T198340PX75pxJACKVERYMINDBUSHWOLF_GQZbfghjklqvwyzrict";
    let mut bytes = [0u8; 8];
    getrandom::fill(&mut bytes)?;
    Ok(bytes
        .iter()
        .map(|byte| char::from(LETTERS[usize::from(byte % 64)]))
        .collect())
}

pub(crate) fn encode_uri_component(text: &str) -> String {
    const KEEP: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_.!~*'()";
    let mut out = String::new();
    for byte in text.bytes() {
        if KEEP.contains(&byte) {
            out.push(char::from(byte));
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}
