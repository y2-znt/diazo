//! Task feedback in the canvas owner (DIA-209): the `feedback` rows, the
//! public feedback routes and the internal calls the Node worker makes.

use tokio_postgres::Row;

use crate::{
    canvas_content_edits::{ContentApplied, ContentFailure, ContentKind},
    canvas_edits::Step,
    canvas_state::{
        CanvasState, LOG_CAP, canonical_agent_name, column, js_trim, opt_column, opt_text, text,
    },
    canvas_tasks::{RunnerPick, agent_role_name, parse_runner_pick},
    database::Param,
    jsjson::JsValue,
    workspaces::random_id,
};

const FEEDBACK_UPSERT: &str = include_str!("../queries/canvas_feedback_upsert.sql");

#[derive(Clone, Debug)]
pub(crate) struct CanvasFeedback {
    pub id: String,
    pub task_id: String,
    pub canvas_id: String,
    pub agent_name: String,
    pub target_agent: Option<String>,
    pub from_name: String,
    pub from_user_id: Option<String>,
    pub text: String,
    pub at: i64,
    pub delivered_at: Option<i64>,
    pub claimed_by: Option<String>,
    pub completed_at: Option<i64>,
    pub failed_at: Option<i64>,
    pub failure_reason: Option<String>,
    pub runner: Option<RunnerPick>,
}

pub(crate) struct ReconcileFeedback {
    pub id: String,
    pub failed_at: Option<i64>,
    pub failure_reason: Option<String>,
}

pub(crate) enum FeedbackAction {
    Add {
        task_id: String,
        from: String,
        from_user_id: Option<String>,
        text: String,
    },
    Take {
        agent_name: String,
        payer: Option<String>,
        runner: Option<String>,
    },
    Fail {
        id: String,
        reason: String,
    },
    Complete {
        id: String,
    },
    Retry {
        id: String,
        by: String,
    },
    Reconcile {
        feedbacks: Vec<ReconcileFeedback>,
    },
}

fn text_param(value: &str) -> Param {
    Param::Text(value.to_owned())
}

fn nullable_text(value: Option<String>) -> Param {
    Param::NullableText(value)
}

fn feedback_upsert_step(feedback: &CanvasFeedback) -> Step {
    let runner = feedback.runner.as_ref().map(|pick| pick.json().to_json());
    (
        FEEDBACK_UPSERT,
        vec![
            text_param(&feedback.id),
            text_param(&feedback.task_id),
            text_param(&feedback.canvas_id),
            text_param(&feedback.agent_name),
            nullable_text(feedback.target_agent.clone()),
            text_param(&feedback.from_name),
            nullable_text(feedback.from_user_id.clone()),
            text_param(&feedback.text),
            Param::Bigint(feedback.at),
            Param::NullableBigint(feedback.delivered_at),
            nullable_text(feedback.claimed_by.clone()),
            Param::NullableBigint(feedback.completed_at),
            Param::NullableBigint(feedback.failed_at),
            nullable_text(feedback.failure_reason.clone()),
            nullable_text(runner),
        ],
    )
}

pub(crate) fn feedback_json(feedback: &CanvasFeedback) -> JsValue {
    let mut fields: Vec<(&str, JsValue)> = vec![
        ("id", JsValue::from(feedback.id.clone())),
        ("taskId", JsValue::from(feedback.task_id.clone())),
        ("canvasId", JsValue::from(feedback.canvas_id.clone())),
        ("agentName", JsValue::from(feedback.agent_name.clone())),
    ];
    if let Some(target_agent) = &feedback.target_agent {
        fields.push(("targetAgent", JsValue::from(target_agent.clone())));
    }
    fields.push(("from", JsValue::from(feedback.from_name.clone())));
    if let Some(from_user_id) = &feedback.from_user_id {
        fields.push(("fromUserId", JsValue::from(from_user_id.clone())));
    }
    if let Some(runner) = &feedback.runner {
        fields.push(("runner", runner.json()));
    }
    fields.push(("text", JsValue::from(feedback.text.clone())));
    fields.push(("at", JsValue::from(feedback.at)));
    if let Some(delivered_at) = feedback.delivered_at {
        fields.push(("deliveredAt", JsValue::from(delivered_at)));
    }
    if let Some(claimed_by) = &feedback.claimed_by {
        fields.push(("claimedBy", JsValue::from(claimed_by.clone())));
    }
    if let Some(completed_at) = feedback.completed_at {
        fields.push(("completedAt", JsValue::from(completed_at)));
    }
    if let Some(failed_at) = feedback.failed_at {
        fields.push(("failedAt", JsValue::from(failed_at)));
    }
    if let Some(failure_reason) = &feedback.failure_reason {
        fields.push(("failureReason", JsValue::from(failure_reason.clone())));
    }
    JsValue::object(fields)
}

pub(crate) fn feedbacks_json(list: &[CanvasFeedback]) -> String {
    JsValue::Array(list.iter().map(feedback_json).collect()).to_json()
}

pub(crate) fn feedback_bytes(feedback: &CanvasFeedback) -> usize {
    160 + feedback_json(feedback).to_json().len()
}

fn feedback_message(feedback: &CanvasFeedback) -> String {
    JsValue::object(vec![
        ("type", JsValue::from("feedback")),
        ("feedback", feedback_json(feedback)),
    ])
    .to_json()
}

fn parse_runner(raw: Option<String>) -> Option<RunnerPick> {
    let raw = raw.filter(|value| !value.is_empty())?;
    let parsed: serde_json::Value = serde_json::from_str(&raw).ok()?;
    parse_runner_pick(Some(&parsed))
}

fn parse_feedback(row: &Row) -> Result<CanvasFeedback, Box<dyn std::error::Error + Send + Sync>> {
    Ok(CanvasFeedback {
        id: text(row, "id")?,
        task_id: text(row, "task_id")?,
        canvas_id: text(row, "canvas_id")?,
        agent_name: canonical_agent_name(&text(row, "agent_name")?),
        target_agent: opt_text(row, "target_agent")?.map(|name| canonical_agent_name(&name)),
        from_name: text(row, "from_name")?,
        from_user_id: opt_text(row, "from_user_id")?,
        text: text(row, "text")?,
        at: column::<i64>(row, "at")?,
        delivered_at: opt_column::<i64>(row, "delivered_at")?,
        claimed_by: opt_text(row, "claimed_by")?.map(|name| canonical_agent_name(&name)),
        completed_at: opt_column::<i64>(row, "completed_at")?,
        failed_at: opt_column::<i64>(row, "failed_at")?,
        failure_reason: opt_text(row, "failure_reason")?,
        runner: parse_runner(opt_text(row, "runner")?),
    })
}

pub(crate) fn parse_feedbacks(
    rows: &[Row],
) -> Result<Vec<CanvasFeedback>, Box<dyn std::error::Error + Send + Sync>> {
    let mut feedback = Vec::new();
    for row in rows {
        if feedback.len() >= LOG_CAP {
            break;
        }
        feedback.push(parse_feedback(row)?);
    }
    Ok(feedback)
}

pub(crate) fn attach_feedback(
    state: &mut CanvasState,
    rows: &[Row],
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    state.feedback = parse_feedbacks(rows)?;
    Ok(())
}

fn feedback_sync(
    canvas: &str,
    action: &str,
    feedbacks: &[CanvasFeedback],
    feedback: Option<&CanvasFeedback>,
    by: Option<&str>,
) -> String {
    let mut fields = vec![
        ("kind", JsValue::from("feedback-action")),
        ("canvasId", JsValue::from(canvas)),
        ("action", JsValue::from(action)),
        (
            "feedbacks",
            JsValue::Array(feedbacks.iter().map(feedback_json).collect()),
        ),
    ];
    if let Some(feedback) = feedback {
        fields.push(("feedback", feedback_json(feedback)));
    }
    if let Some(by) = by {
        fields.push(("by", JsValue::from(by)));
    }
    JsValue::object(fields).to_json()
}

fn find_feedback(tasks: &[CanvasFeedback], id: &str) -> Option<usize> {
    tasks.iter().position(|feedback| feedback.id == id)
}

fn effective_runner<'a>(
    feedback: &'a CanvasFeedback,
    state: &'a CanvasState,
) -> Option<&'a RunnerPick> {
    feedback.runner.as_ref().or_else(|| {
        state
            .tasks
            .iter()
            .find(|task| task.id == feedback.task_id)
            .and_then(|task| task.runner.as_ref())
    })
}

pub(crate) fn apply_feedback_action(
    mut next: CanvasState,
    action: &FeedbackAction,
    now: i64,
) -> Result<ContentApplied, ContentFailure> {
    match action {
        FeedbackAction::Add {
            task_id,
            from,
            from_user_id,
            text,
        } => {
            let clean = js_trim(text).to_owned();
            if clean.is_empty() {
                return Err(ContentFailure::NotFound(
                    "task not found or empty text".to_owned(),
                ));
            }
            let Some(task) = next.tasks.iter().find(|task| task.id == *task_id).cloned() else {
                return Err(ContentFailure::NotFound(
                    "task not found or empty text".to_owned(),
                ));
            };
            let id = random_id::<8>().map_err(|_| ContentFailure::Random)?;
            let feedback = CanvasFeedback {
                id,
                task_id: task_id.clone(),
                canvas_id: next.id.clone(),
                agent_name: task.agent_name.clone(),
                target_agent: agent_role_name(&task.agent_name).map(str::to_owned),
                from_name: from.clone(),
                from_user_id: from_user_id.clone().filter(|id| !id.is_empty()),
                text: clean,
                at: now,
                delivered_at: None,
                claimed_by: None,
                completed_at: None,
                failed_at: None,
                failure_reason: None,
                runner: task.runner.clone(),
            };
            next.feedback.insert(0, feedback.clone());
            next.feedback.truncate(LOG_CAP);
            let step = feedback_upsert_step(&feedback);
            let message = feedback_message(&feedback);
            let sync = feedback_sync(
                &next.id,
                "added",
                std::slice::from_ref(&feedback),
                Some(&feedback),
                None,
            );
            Ok(ContentApplied {
                state: Some(next.clone()),
                steps: vec![step],
                body: feedback_json(&feedback).to_json(),
                kind: ContentKind::Json { read: false },
                messages: vec![message],
                sync: vec![sync],
            })
        }
        FeedbackAction::Take {
            agent_name,
            payer,
            runner,
        } => {
            let pending: Vec<usize> = next
                .feedback
                .iter()
                .enumerate()
                .filter(|(_, feedback)| {
                    feedback.delivered_at.is_none()
                        && feedback.failed_at.is_none()
                        && feedback
                            .target_agent
                            .as_deref()
                            .is_none_or(|target| target == agent_name)
                        && payer.as_deref().is_none_or(|payer| {
                            feedback.from_user_id.as_deref().unwrap_or("") == payer
                        })
                        && runner.as_deref().is_none_or(|runner| {
                            effective_runner(feedback, &next)
                                .map(RunnerPick::key)
                                .unwrap_or_default()
                                == runner
                        })
                })
                .map(|(index, _)| index)
                .collect();
            if pending.is_empty() {
                return Ok(ContentApplied {
                    state: None,
                    steps: Vec::new(),
                    body: "[]".to_owned(),
                    kind: ContentKind::Json { read: false },
                    messages: Vec::new(),
                    sync: Vec::new(),
                });
            }
            let mut steps = Vec::new();
            let mut messages = Vec::new();
            let mut taken = Vec::new();
            for index in pending {
                let feedback = &mut next.feedback[index];
                feedback.delivered_at = Some(now);
                feedback.claimed_by = Some(agent_name.clone());
                steps.push(feedback_upsert_step(feedback));
                messages.push(feedback_message(feedback));
                taken.push(feedback.clone());
            }
            let sync = feedback_sync(&next.id, "claimed", &taken, None, None);
            Ok(ContentApplied {
                state: Some(next.clone()),
                steps,
                body: JsValue::Array(taken.iter().map(feedback_json).collect()).to_json(),
                kind: ContentKind::Json { read: false },
                messages,
                sync: vec![sync],
            })
        }
        FeedbackAction::Fail { id, reason } => {
            let Some(index) = find_feedback(&next.feedback, id) else {
                return Ok(ContentApplied {
                    state: None,
                    steps: Vec::new(),
                    body: "null".to_owned(),
                    kind: ContentKind::Json { read: false },
                    messages: Vec::new(),
                    sync: Vec::new(),
                });
            };
            let feedback = &mut next.feedback[index];
            feedback.failed_at = Some(now);
            feedback.failure_reason = Some(reason.clone());
            let feedback = feedback.clone();
            let step = feedback_upsert_step(&feedback);
            let message = feedback_message(&feedback);
            let sync = feedback_sync(
                &next.id,
                "failed",
                std::slice::from_ref(&feedback),
                Some(&feedback),
                None,
            );
            Ok(ContentApplied {
                state: Some(next.clone()),
                steps: vec![step],
                body: feedback_json(&feedback).to_json(),
                kind: ContentKind::Json { read: false },
                messages: vec![message],
                sync: vec![sync],
            })
        }
        FeedbackAction::Complete { id } => {
            let Some(index) = find_feedback(&next.feedback, id) else {
                return Ok(ContentApplied {
                    state: None,
                    steps: Vec::new(),
                    body: "null".to_owned(),
                    kind: ContentKind::Json { read: false },
                    messages: Vec::new(),
                    sync: Vec::new(),
                });
            };
            let feedback = &mut next.feedback[index];
            feedback.completed_at = Some(now);
            feedback.failed_at = None;
            feedback.failure_reason = None;
            let feedback = feedback.clone();
            let step = feedback_upsert_step(&feedback);
            let message = feedback_message(&feedback);
            let sync = feedback_sync(
                &next.id,
                "completed",
                std::slice::from_ref(&feedback),
                Some(&feedback),
                None,
            );
            Ok(ContentApplied {
                state: Some(next.clone()),
                steps: vec![step],
                body: feedback_json(&feedback).to_json(),
                kind: ContentKind::Json { read: false },
                messages: vec![message],
                sync: vec![sync],
            })
        }
        FeedbackAction::Retry { id, by } => {
            let Some(index) = find_feedback(&next.feedback, id) else {
                return Err(ContentFailure::NotFound("feedback not found".to_owned()));
            };
            if next.feedback[index].failed_at.is_none() {
                let feedback = next.feedback[index].clone();
                return Ok(ContentApplied {
                    state: None,
                    steps: Vec::new(),
                    body: feedback_json(&feedback).to_json(),
                    kind: ContentKind::Json { read: false },
                    messages: Vec::new(),
                    sync: Vec::new(),
                });
            }
            let feedback = &mut next.feedback[index];
            feedback.delivered_at = None;
            feedback.claimed_by = None;
            feedback.completed_at = None;
            feedback.failed_at = None;
            feedback.failure_reason = None;
            let feedback = feedback.clone();
            let step = feedback_upsert_step(&feedback);
            let message = feedback_message(&feedback);
            let sync = feedback_sync(
                &next.id,
                "retried",
                std::slice::from_ref(&feedback),
                Some(&feedback),
                Some(by),
            );
            Ok(ContentApplied {
                state: Some(next.clone()),
                steps: vec![step],
                body: feedback_json(&feedback).to_json(),
                kind: ContentKind::Json { read: false },
                messages: vec![message],
                sync: vec![sync],
            })
        }
        FeedbackAction::Reconcile { feedbacks } => {
            let mut steps = Vec::new();
            let mut messages = Vec::new();
            for entry in feedbacks {
                let Some(index) = next.feedback.iter().position(|item| item.id == entry.id) else {
                    continue;
                };
                if next.feedback[index].completed_at.is_some()
                    || next.feedback[index].failed_at.is_some()
                {
                    continue;
                }
                let feedback = &mut next.feedback[index];
                let mut dirty = false;
                if let Some(failed_at) = entry.failed_at {
                    feedback.failed_at = Some(failed_at);
                    dirty = true;
                }
                if let Some(reason) = &entry.failure_reason {
                    feedback.failure_reason = Some(reason.clone());
                    dirty = true;
                }
                if !dirty {
                    continue;
                }
                let feedback = feedback.clone();
                next.feedback[index] = feedback.clone();
                steps.push(feedback_upsert_step(&feedback));
                messages.push(feedback_message(&feedback));
            }
            if steps.is_empty() {
                Ok(ContentApplied {
                    state: None,
                    steps: Vec::new(),
                    body: "null".to_owned(),
                    kind: ContentKind::Json { read: false },
                    messages: Vec::new(),
                    sync: Vec::new(),
                })
            } else {
                Ok(ContentApplied {
                    state: Some(next.clone()),
                    steps,
                    body: "null".to_owned(),
                    kind: ContentKind::Json { read: false },
                    messages,
                    sync: Vec::new(),
                })
            }
        }
    }
}
