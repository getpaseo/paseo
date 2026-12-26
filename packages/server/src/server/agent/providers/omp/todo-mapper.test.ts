import { describe, expect, test } from "vitest";

import { OmpTodoPhaseSchema, OmpTodoReminderEventSchema } from "./rpc-types.js";
import { parseToolResult } from "./tool-call-detail.js";
import {
  isOmpTodoPhaseArray,
  mapOmpTodoReminderEvent,
  mapOmpTodoState,
  mapOmpTodoToolResult,
} from "./todo-mapper.js";

const TODO_PHASES = [
  {
    name: "Tasks",
    tasks: [
      { content: "alpha task", status: "completed" },
      { content: "beta task", status: "in_progress" },
      { content: "gamma task", status: "pending" },
    ],
  },
] as const;

describe("OMP todo mapper", () => {
  test("maps todo tool results without losing progress status", () => {
    expect(
      mapOmpTodoToolResult(
        parseToolResult({
          content: [],
          details: {
            phases: [
              {
                name: "Tasks",
                tasks: [
                  { content: "alpha task", status: "in_progress" },
                  { content: "beta task", status: "pending" },
                  { content: "gamma task", status: "pending" },
                ],
              },
            ],
          },
        }),
      ),
    ).toEqual({
      type: "todo",
      items: [
        { text: "alpha task", status: "in_progress", completed: false },
        { text: "beta task", status: "pending", completed: false },
        { text: "gamma task", status: "pending", completed: false },
      ],
    });

    expect(
      mapOmpTodoToolResult(parseToolResult({ content: [], details: { phases: TODO_PHASES } })),
    ).toEqual({
      type: "todo",
      items: [
        { text: "alpha task", status: "completed", completed: true },
        { text: "beta task", status: "in_progress", completed: false },
        { text: "gamma task", status: "pending", completed: false },
      ],
    });
  });

  test("maps todo reminder events", () => {
    expect(
      mapOmpTodoReminderEvent({
        type: "todo_reminder",
        todos: [
          { content: "beta task", status: "in_progress" },
          { content: "gamma task", status: "pending" },
        ],
      }),
    ).toEqual({
      type: "todo",
      items: [
        { text: "beta task", status: "in_progress", completed: false },
        { text: "gamma task", status: "pending", completed: false },
      ],
    });
  });

  test("hydrates current todos from session state", () => {
    expect(
      mapOmpTodoState({
        model: null,
        thinkingLevel: "medium",
        isStreaming: false,
        isCompacting: false,
        sessionId: "session",
        messageCount: 0,
        queuedMessageCount: 0,
        todoPhases: TODO_PHASES,
      }),
    ).toEqual([
      {
        type: "todo",
        items: [
          { text: "alpha task", status: "completed", completed: true },
          { text: "beta task", status: "in_progress", completed: false },
          { text: "gamma task", status: "pending", completed: false },
        ],
      },
    ]);
  });

  test("drops malformed todo inputs", () => {
    expect(mapOmpTodoReminderEvent({ type: "todo_reminder", todos: [{ content: 1 }] })).toBeNull();
    expect(
      mapOmpTodoToolResult({ details: { phases: [{ name: "Bad", tasks: [{}] }] } }),
    ).toBeNull();
  });

  test("keeps blocked work visible and excludes abandoned work from active todos", () => {
    const phases = [
      {
        name: "Tasks",
        tasks: [
          { content: "Wait for access", status: "blocked", blocker: "approval" },
          { content: "Old approach", status: "abandoned" },
        ],
      },
    ];
    const expected = {
      type: "todo",
      items: [{ text: "Wait for access (blocked: approval)", status: "pending", completed: false }],
    };
    expect(mapOmpTodoToolResult(parseToolResult({ content: [], details: { phases } }))).toEqual(
      expected,
    );
    expect(
      mapOmpTodoState({
        isStreaming: false,
        isCompacting: false,
        sessionId: "s",
        todoPhases: phases,
      }),
    ).toEqual([expected]);
    expect(
      mapOmpTodoToolResult(
        parseToolResult({
          content: [],
          details: {
            phases: [{ name: "Tasks", tasks: [{ content: "Old approach", status: "abandoned" }] }],
          },
        }),
      ),
    ).toEqual({ type: "todo", items: [] });
  });

  test("matches Zod schemas across valid, unknown-key, empty, and malformed inputs", () => {
    const phaseCases: unknown[] = [
      [],
      [{ name: "Empty", tasks: [], extraPhase: true }],
      [
        {
          name: "P1",
          tasks: [
            { content: "a", status: "blocked", extraTask: 1 },
            { content: "b", status: "blocked", blocker: "" },
            { content: "c", status: "pending", blocker: "ignored-when-pending" },
          ],
          extraPhase: "ok",
        },
      ],
      null,
      undefined,
      "not-array",
      {},
      [null],
      [{ name: 123, tasks: [] }],
      [{ name: "P1", tasks: "bad" }],
      [{ name: "P1", tasks: [{ content: "a", status: "unknown" }] }],
      [{ name: "P1", tasks: [{ content: "a", status: "blocked", blocker: null }] }],
      [{ name: "P1", tasks: [{ content: "a", status: "blocked", blocker: 42 }] }],
    ];
    const phaseArraySchema = OmpTodoPhaseSchema.array();
    for (const candidate of phaseCases) {
      expect(isOmpTodoPhaseArray(candidate)).toBe(phaseArraySchema.safeParse(candidate).success);
    }

    const reminderCases: unknown[] = [
      {
        type: "todo_reminder",
        todos: [{ content: "x", status: "blocked", extra: true }],
        extraEvent: 1,
      },
      { type: "todo_reminder", todos: [] },
      { type: "other_event", todos: [] },
      { type: "todo_reminder", todos: [{ content: "x", status: "pending", blocker: 99 }] },
      null,
      [],
    ];
    for (const candidate of reminderCases) {
      const zodRes = OmpTodoReminderEventSchema.safeParse(candidate);
      const mapped = mapOmpTodoReminderEvent(candidate);
      if (!zodRes.success || zodRes.data.todos.length === 0) {
        expect(mapped).toBeNull();
      } else {
        expect(mapped).not.toBeNull();
      }
    }
  });
});
