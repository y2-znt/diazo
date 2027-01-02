use axum::{
    http::{
        HeaderMap, Method, Uri,
        header::{AUTHORIZATION, CACHE_CONTROL, CONTENT_TYPE, COOKIE, ORIGIN, PRAGMA},
    },
    response::{IntoResponse, Response},
};

use super::{Cookies, Failure, Sessions, node_would_write, now_ms};

const QUERY: &str = include_str!("../../queries/session_preview.sql");

impl Sessions {
    /// Compare the read-only response for a live session before migrating its writes.
    pub(crate) async fn preview(
        &self,
        method: &Method,
        uri: &Uri,
        headers: &HeaderMap,
    ) -> Option<Response> {
        if *method != Method::GET
            || headers.contains_key(ORIGIN)
            || headers.contains_key(AUTHORIZATION)
        {
            return None;
        }
        let disable_refresh = match uri.path_and_query()?.as_str() {
            "/api/auth/get-session" | "/api/auth/get-session?disableCookieCache=true" => false,
            "/api/auth/get-session?disableRefresh=true"
            | "/api/auth/get-session?disableCookieCache=true&disableRefresh=true"
            | "/api/auth/get-session?disableRefresh=true&disableCookieCache=true" => true,
            _ => return None,
        };
        let body = if headers.contains_key(COOKIE) {
            let cookies = Cookies::read(headers.get_all(COOKIE))?;
            if cookies.names_render_token()
                || cookies.names_cookie_or_chunks(&self.session_data_cookie)
            {
                return None;
            }
            let token = cookies.signed(&self.session_cookie, &self.secret)?;
            let remembered = cookies
                .signed(&self.dont_remember_cookie, &self.secret)
                .is_none();
            self.preview_body(&token, remembered && !disable_refresh)
                .await
                .ok()??
        } else {
            "null".to_owned()
        };
        Some(
            (
                [
                    (CACHE_CONTROL, "no-store"),
                    (PRAGMA, "no-cache"),
                    (CONTENT_TYPE, "application/json"),
                ],
                body,
            )
                .into_response(),
        )
    }

    async fn preview_body(&self, token: &str, remembered: bool) -> Result<Option<String>, Failure> {
        let rows = self.database.rows(QUERY, &[token]).await?;
        let Some(row) = rows.first() else {
            return Ok(None);
        };
        let expires_at = row.try_get("expires_at_ms")?;
        if node_would_write(expires_at, now_ms(), remembered) {
            return Ok(None);
        }
        Ok(Some(row.try_get("body")?))
    }
}
