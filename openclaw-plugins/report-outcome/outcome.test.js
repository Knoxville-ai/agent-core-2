import { describe, expect, it } from "vitest";

import {
  buildOutcomeParams,
  buildStartTaskParams,
  conversationIdFromSessionKey,
  isVoiceSessionKey,
  isReportOutcomeTool,
  isEscalateToHumanTool,
  isSendCustomerEmailTool,
  isLearningLinkTool,
  isReminderSessionTool,
  isRememberTool,
  isRuleProposalTool,
  conversationIdParamFor,
  isAttachToReplyTool,
  isStartTaskTool,
  needsConversationId,
  taskIdFromSessionKey,
} from "./outcome.js";

describe("conversationIdParamFor", () => {
  it("uses conversation_id for the tools that act ON a session", () => {
    expect(conversationIdParamFor("report_outcome")).toBe("conversation_id");
    expect(conversationIdParamFor("knoxville_platform__attach_to_reply")).toBe("conversation_id");
    expect(conversationIdParamFor("knoxville_platform__start_task")).toBe(
      "conversation_id",
    );
    // escalate_to_human parks the session it names (0048), so it takes the same
    // conversation_id the runtime stamps for report_outcome.
    expect(conversationIdParamFor("knoxville_platform__escalate_to_human")).toBe(
      "conversation_id",
    );
    // send_customer_email parks the session too (0068), until a human approves.
    expect(conversationIdParamFor("knoxville_platform__send_customer_email")).toBe(
      "conversation_id",
    );
  });

  it("uses caller_conversation_id for the tools that OPEN a session", () => {
    // Those two already RETURN a conversation_id (the new one), so taking one
    // as input under the same name would be ambiguous.
    expect(conversationIdParamFor("start_conversation")).toBe(
      "caller_conversation_id",
    );
    expect(
      conversationIdParamFor("knoxville_platform__start_agent_conversation"),
    ).toBe("caller_conversation_id");
  });

  it("returns null for everything else", () => {
    for (const name of ["exec", "send_message", "recall", "wait_for_task", null]) {
      expect(conversationIdParamFor(name), String(name)).toBeNull();
    }
  });
});

describe("buildOutcomeParams with an explicit param name", () => {
  it("stamps under the requested key", () => {
    expect(
      buildOutcomeParams({ slug: "sanmar" }, "conv-1", "caller_conversation_id"),
    ).toEqual({ slug: "sanmar", caller_conversation_id: "conv-1" });
  });

  it("no-ops when that key is already correct", () => {
    expect(
      buildOutcomeParams(
        { caller_conversation_id: "conv-1" },
        "conv-1",
        "caller_conversation_id",
      ),
    ).toBeNull();
  });
});

describe("taskIdFromSessionKey", () => {
  it("returns the task id for a task: session key", () => {
    expect(taskIdFromSessionKey("task:abc-123")).toBe("abc-123");
  });

  it("returns null for a conversation session or a blank/absent key", () => {
    for (const key of ["webchat:c1", "a2a:c1", "task:", "", null, undefined]) {
      expect(taskIdFromSessionKey(key), String(key)).toBeNull();
    }
  });
});

describe("isEscalateToHumanTool", () => {
  it("matches the bare and server-prefixed tool name", () => {
    expect(isEscalateToHumanTool("escalate_to_human")).toBe(true);
    expect(isEscalateToHumanTool("knoxville_platform.escalate_to_human")).toBe(true);
    expect(isEscalateToHumanTool("knoxville_platform__escalate_to_human")).toBe(true);
  });

  it("does not match neighbouring tools", () => {
    for (const name of ["report_outcome", "start_task", "send_message", null]) {
      expect(isEscalateToHumanTool(name), String(name)).toBe(false);
    }
  });
});

describe("isSendCustomerEmailTool", () => {
  it("matches the bare and server-prefixed tool name", () => {
    expect(isSendCustomerEmailTool("send_customer_email")).toBe(true);
    expect(isSendCustomerEmailTool("knoxville_platform.send_customer_email")).toBe(true);
    expect(isSendCustomerEmailTool("knoxville_platform:send_customer_email")).toBe(true);
    expect(isSendCustomerEmailTool("knoxville_platform__send_customer_email")).toBe(true);
  });

  it("does not collide with the team send_email tool (either direction)", () => {
    // "send_customer_email" does not contain the "send_email" substring, and
    // vice versa — the two suffixes are disjoint.
    expect(isSendCustomerEmailTool("send_email")).toBe(false);
    expect(isEscalateToHumanTool("send_customer_email")).toBe(false);
    expect(conversationIdParamFor("send_email")).toBe("conversation_id");
    expect(conversationIdParamFor("send_customer_email")).toBe("conversation_id");
  });

  it("does not match neighbouring tools", () => {
    for (const name of ["send_email", "send_message", "report_outcome", null]) {
      expect(isSendCustomerEmailTool(name), String(name)).toBe(false);
    }
  });
});

describe("isStartTaskTool", () => {
  it("matches the bare and server-prefixed tool name", () => {
    expect(isStartTaskTool("start_task")).toBe(true);
    expect(isStartTaskTool("knoxville_platform.start_task")).toBe(true);
    expect(isStartTaskTool("knoxville_platform:start_task")).toBe(true);
    expect(isStartTaskTool("knoxville_platform__start_task")).toBe(true);
  });

  it("does not match neighbouring task tools", () => {
    for (const name of [
      "wait_for_task",
      "get_task_result",
      "cancel_task",
      "report_task_progress",
      "start_tasks",
    ]) {
      expect(isStartTaskTool(name), name).toBe(false);
    }
  });
});

describe("needsConversationId", () => {
  it("covers both tools that require a runtime-supplied conversation id", () => {
    expect(needsConversationId("report_outcome")).toBe(true);
    expect(needsConversationId("start_task")).toBe(true);
  });

  it("leaves every other tool alone", () => {
    for (const name of ["exec", "send_message", "wait_for_task", "recall"]) {
      expect(needsConversationId(name), name).toBe(false);
    }
  });
});

describe("buildStartTaskParams", () => {
  it("stamps the caller's conversation id so the task gets a card and a callback", () => {
    // Without this the task still runs, but parent_conversation_id is null:
    // no card in the thread and nobody is ever woken with the result. That was
    // a real failure in the field, not a hypothetical.
    const out = buildStartTaskParams(
      { slug: "sanmar", instructions: "check inventory" },
      "conv-1",
    );
    expect(out).toEqual({
      slug: "sanmar",
      instructions: "check inventory",
      conversation_id: "conv-1",
    });
  });

  it("overrides a conversation id the model invented", () => {
    const out = buildStartTaskParams(
      { instructions: "x", conversation_id: "guessed" },
      "conv-1",
    );
    expect(out.conversation_id).toBe("conv-1");
  });

  it("leaves the call unchanged from a task session (a sub-task has no conversation)", () => {
    expect(
      buildStartTaskParams({ instructions: "x" }, conversationIdFromSessionKey("task:t-1")),
    ).toBeNull();
  });
});

describe("isReportOutcomeTool", () => {
  it("matches the bare and server-prefixed tool name", () => {
    expect(isReportOutcomeTool("report_outcome")).toBe(true);
    expect(isReportOutcomeTool("knoxville_platform.report_outcome")).toBe(true);
    expect(isReportOutcomeTool("knoxville_platform:report_outcome")).toBe(true);
    expect(isReportOutcomeTool("knoxville_platform__report_outcome")).toBe(true);
    expect(isReportOutcomeTool("knoxville_platform/report_outcome")).toBe(true);
  });

  it("does not match unrelated tools", () => {
    expect(isReportOutcomeTool("report_outcomes")).toBe(false);
    expect(isReportOutcomeTool("start_agent_conversation")).toBe(false);
    expect(isReportOutcomeTool("exec")).toBe(false);
    expect(isReportOutcomeTool(undefined)).toBe(false);
    expect(isReportOutcomeTool(null)).toBe(false);
  });
});

describe("phone call escalation tools", () => {
  it("get the call's conversation id stamped", () => {
    expect(conversationIdParamFor("knoxville_platform__list_call_escalations")).toBe("conversation_id");
    expect(conversationIdParamFor("knoxville_platform__answer_call_escalation")).toBe("conversation_id");
  });
});

describe("conversationIdFromSessionKey", () => {
  it("never reads a phone call's session as a conversation id", () => {
    // voice:<digits> would otherwise stamp the caller's phone number as the id.
    expect(conversationIdFromSessionKey("voice:19016512542")).toBeNull();
    expect(conversationIdFromSessionKey("voice:call:abc")).toBeNull();
    expect(conversationIdFromSessionKey("agent:main:voice:19016512542")).toBeNull();
    expect(isVoiceSessionKey("voice:19016512542")).toBe(true);
    expect(isVoiceSessionKey("agent:main:voice:call:x")).toBe(true);
    expect(isVoiceSessionKey("webchat:conv-1")).toBe(false);
    expect(isVoiceSessionKey(undefined)).toBe(false);
  });

  it("strips the webchat: / a2a: prefix", () => {
    expect(conversationIdFromSessionKey("webchat:conv-1")).toBe("conv-1");
    expect(conversationIdFromSessionKey("a2a:conv-2")).toBe("conv-2");
  });

  it("returns null for a key it cannot read", () => {
    expect(conversationIdFromSessionKey("no-separator")).toBeNull();
    expect(conversationIdFromSessionKey("webchat:")).toBeNull();
    expect(conversationIdFromSessionKey("")).toBeNull();
    expect(conversationIdFromSessionKey(undefined)).toBeNull();
    expect(conversationIdFromSessionKey(null)).toBeNull();
  });

  it("returns null for a task session — a task id is not a conversation id", () => {
    // A long-running task executor runs under `task:<taskId>` (console 0047).
    // Reading the suffix as a conversation id would send the platform a close
    // for a conversation that does not exist; a task reports its terminal state
    // through the task callback API instead.
    expect(conversationIdFromSessionKey("task:11111111-2222-3333")).toBeNull();
    expect(conversationIdFromSessionKey("task:")).toBeNull();
  });
});

describe("buildOutcomeParams", () => {
  it("stamps conversation_id onto the model's params (the headline case)", () => {
    const out = buildOutcomeParams(
      { status: "success", summary: "Synced 3 orders." },
      "conv-1",
    );
    expect(out).toEqual({
      status: "success",
      summary: "Synced 3 orders.",
      conversation_id: "conv-1",
    });
  });

  it("overrides a conversation_id the model tried to supply (runtime is authoritative)", () => {
    const out = buildOutcomeParams(
      { status: "success", conversation_id: "hallucinated" },
      "conv-real",
    );
    expect(out.conversation_id).toBe("conv-real");
  });

  it("returns null when there is no id to inject", () => {
    expect(buildOutcomeParams({ status: "success" }, null)).toBeNull();
    expect(buildOutcomeParams({ status: "success" }, "")).toBeNull();
  });

  it("returns null when the id is already exactly correct (no-op)", () => {
    expect(
      buildOutcomeParams({ status: "success", conversation_id: "conv-1" }, "conv-1"),
    ).toBeNull();
  });

  it("does not mutate the input params", () => {
    const params = { status: "success" };
    buildOutcomeParams(params, "conv-1");
    expect(params).toEqual({ status: "success" });
  });
});

describe("headline: the model reports on the exact session it is serving", () => {
  it("derives the delegated conversation for an a2a turn, the own one for webchat", () => {
    // Model what the plugin does per report_outcome call: derive the id from the
    // session key, then stamp it onto the params the model emitted.
    const a2a = buildOutcomeParams(
      { status: "success", summary: "Answered the delegated question." },
      conversationIdFromSessionKey("a2a:conv-delegated"),
    );
    expect(a2a.conversation_id).toBe("conv-delegated");

    const webchat = buildOutcomeParams(
      { status: "failure", summary: "Could not reach the vendor API." },
      conversationIdFromSessionKey("webchat:conv-own"),
    );
    expect(webchat.conversation_id).toBe("conv-own");
  });
});

describe("isLearningLinkTool", () => {
  it("matches ask_question and submit_for_review, bare and prefixed", () => {
    expect(isLearningLinkTool("ask_question")).toBe(true);
    expect(isLearningLinkTool("knoxville_platform__submit_for_review")).toBe(true);
    expect(isLearningLinkTool("knoxville_platform.ask_question")).toBe(true);
  });

  it("does not match the other learning tools or neighbours", () => {
    for (const name of ["check_lessons", "get_feedback", "propose_lesson", "escalate_to_human", null]) {
      expect(isLearningLinkTool(name), String(name)).toBe(false);
    }
  });

  it("stamps conversation_id outside a task session", () => {
    expect(conversationIdParamFor("ask_question")).toBe("conversation_id");
    expect(conversationIdParamFor("submit_for_review")).toBe("conversation_id");
  });
});

describe("propose_rule stamping (0321)", () => {
  it("matches propose_rule and its old name propose_lesson, bare and prefixed", () => {
    expect(isRuleProposalTool("propose_rule")).toBe(true);
    expect(isRuleProposalTool("knoxville_platform__propose_rule")).toBe(true);
    expect(isRuleProposalTool("knoxville_platform.propose_rule")).toBe(true);
    expect(isRuleProposalTool("propose_lesson")).toBe(true);
    expect(isRuleProposalTool("knoxville_platform__propose_lesson")).toBe(true);
  });

  it("does not match the rule readers or neighbours", () => {
    for (const name of ["check_rules", "check_lessons", "get_feedback", "propose_rules", "remember", null]) {
      expect(isRuleProposalTool(name), String(name)).toBe(false);
    }
  });

  it("stamps conversation_id outside a task session, overriding a model-typed one", () => {
    expect(conversationIdParamFor("propose_rule")).toBe("conversation_id");
    expect(conversationIdParamFor("knoxville_platform__propose_lesson")).toBe("conversation_id");
    expect(conversationIdParamFor("check_rules")).toBe(null);
    const conv = conversationIdFromSessionKey("webchat:conv-1");
    expect(buildOutcomeParams({ rule: "CC the AM on quotes", conversation_id: "made-up" }, conv)).toEqual({
      rule: "CC the AM on quotes",
      conversation_id: "conv-1",
    });
  });
});

describe("isReminderSessionTool", () => {
  it("matches create_reminder and resolve_reminder, bare and prefixed", () => {
    expect(isReminderSessionTool("create_reminder")).toBe(true);
    expect(isReminderSessionTool("knoxville_platform__create_reminder")).toBe(true);
    expect(isReminderSessionTool("knoxville_platform.create_reminder")).toBe(true);
    expect(isReminderSessionTool("resolve_reminder")).toBe(true);
    expect(isReminderSessionTool("knoxville_platform__resolve_reminder")).toBe(true);
  });

  it("does not match the other reminder tools or neighbours", () => {
    for (const name of ["list_my_reminders", "cancel_reminder", "create_routine", "resolve_reminders", null]) {
      expect(isReminderSessionTool(name), String(name)).toBe(false);
    }
  });

  it("stamps conversation_id outside a task session", () => {
    // create: who the reminder reports to. resolve: whether this call may close it.
    expect(conversationIdParamFor("knoxville_platform__create_reminder")).toBe("conversation_id");
    expect(conversationIdParamFor("knoxville_platform__resolve_reminder")).toBe("conversation_id");
    expect(conversationIdParamFor("cancel_reminder")).toBe(null);
  });
});

describe("publish_artifact stamping (0138)", () => {
  it("stamps conversation_id outside a task session — it decides whose page it is", () => {
    expect(conversationIdParamFor("publish_artifact")).toBe("conversation_id");
    expect(conversationIdParamFor("knoxville_platform__publish_artifact")).toBe("conversation_id");
  });

  it("leaves the read-only artifact tools alone", () => {
    expect(conversationIdParamFor("get_artifact")).toBe(null);
    expect(conversationIdParamFor("list_my_artifacts")).toBe(null);
  });
});

describe("remember stamping (0266)", () => {
  it("matches remember, bare and prefixed", () => {
    expect(isRememberTool("remember")).toBe(true);
    expect(isRememberTool("knoxville_platform__remember")).toBe(true);
    expect(isRememberTool("knoxville_platform.remember")).toBe(true);
    expect(isRememberTool("knoxville_platform:remember")).toBe(true);
  });

  it("does not match the other memory tools or neighbours", () => {
    for (const name of ["recall", "create_reminder", "resolve_reminder", "remember_memory", "unremember", null]) {
      expect(isRememberTool(name), String(name)).toBe(false);
    }
  });

  it("stamps conversation_id outside a task session, overriding a model-typed one", () => {
    expect(conversationIdParamFor("knoxville_platform__remember")).toBe("conversation_id");
    const conv = conversationIdFromSessionKey("webchat:conv-1");
    expect(buildOutcomeParams({ body: "b", conversation_id: "made-up" }, conv, "conversation_id")).toEqual({
      body: "b",
      conversation_id: "conv-1",
    });
  });

  it("takes task_id in a task session (the platform resolves its work conversation)", () => {
    const taskId = taskIdFromSessionKey("task:t-9");
    expect(conversationIdFromSessionKey("task:t-9")).toBe(null);
    expect(buildOutcomeParams({ body: "b" }, taskId, "task_id")).toEqual({ body: "b", task_id: "t-9" });
  });
});

describe("isAttachToReplyTool", () => {
  it("matches attach_to_reply, bare and prefixed, and nothing else", () => {
    expect(isAttachToReplyTool("attach_to_reply")).toBe(true);
    expect(isAttachToReplyTool("knoxville_platform__attach_to_reply")).toBe(true);
    expect(isAttachToReplyTool("send_email")).toBe(false);
    expect(isAttachToReplyTool(null)).toBe(false);
  });
});
