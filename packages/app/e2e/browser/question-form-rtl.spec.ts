import { expect, type Locator, type Page } from "@playwright/test";
import { test } from "../support/fixtures";
import { openAgentRoute, seedMockAgentWorkspace } from "../support/helpers/mock-agent";
import {
  expectCurrentQuestion,
  fillQuestionAnswer,
  openQuestion,
  waitForQuestionPrompt,
} from "../support/helpers/questions";

const questions = [
  {
    question: "איזה מסד נתונים נשתמש בו לשמירת הסשנים?",
    label: "מסד נתונים רגיל",
    description: "יציב וקל לגיבוי.",
  },
  {
    question: "Redis أم Postgres: أيهما أنسب لتخزين الجلسات؟",
    label: "قاعدة بيانات عادية",
    description: "مستقرة وسهلة النسخ الاحتياطي.",
  },
  {
    question: "npm run build فشل في الخطوة الأخيرة. هل نعيد المحاولة؟",
    label: "لا، توقف هنا",
    description: "سأراجع الخطأ بنفسي.",
  },
  {
    question: "Which database should we use for sessions (סשנים)?",
    label: "In memory",
    description: "Fast, but data is lost on restart.",
  },
];
const soft = expect.configure({ soft: true });

async function measureFirstLine(text: Locator, container: Locator) {
  const box = await container.boundingBox();
  if (!box) throw new Error("container is not visible");
  return text.evaluate((el, c) => {
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT, {
      acceptNode: (node) =>
        node.parentElement?.closest("code") ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT,
    });
    const node = walker.nextNode();
    const host = node?.parentElement ?? el;
    const range = document.createRange();
    // Measure a short first-line fragment so a nearly full line cannot make
    // the edge comparison vacuous at phone width.
    const start = Math.max(0, node?.textContent?.search(/\S/) ?? 0);
    if (node) range.setStart(node, start);
    if (node) range.setEnd(node, Math.min(node.textContent?.length ?? 0, start + 12));
    const rect = range.getClientRects()[0] ?? host.getBoundingClientRect();
    return {
      direction: getComputedStyle(host).direction,
      leftGap: rect.left - c.x,
      rightGap: c.x + c.width - rect.right,
      width: rect.width,
      containerWidth: c.width,
    };
  }, box);
}

async function checkQuestion(page: Page, index: number, direction: "rtl" | "ltr") {
  const data = questions[index - 1];
  if (index > 1) await openQuestion(page, { index, total: 4 });
  await expectCurrentQuestion(page, { index, total: 4, question: data.question });
  const card = page.getByTestId("question-form-card").first();
  const question = card.getByTestId("question-form-current-question");
  const row = card.getByRole(index === 3 ? "checkbox" : "radio", { name: data.label });
  const label = row.getByText(data.label, { exact: true });
  const description = row.getByTestId("question-form-option-description");
  const texts = [question, label, description];
  for (const text of texts) {
    if (direction === "rtl") {
      await soft
        .poll(async () => (await measureFirstLine(text, card)).direction, { timeout: 5_000 })
        .toBe("rtl");
    } else {
      await soft
        .poll(async () => (await measureFirstLine(text, card)).direction, { timeout: 5_000 })
        .toBe("ltr");
    }
  }
  for (const text of texts) {
    await soft
      .poll(
        async () => {
          const m = await measureFirstLine(text, card);
          return m.width / m.containerWidth;
        },
        { timeout: 5_000 },
      )
      .toBeLessThan(0.7);
    if (direction === "rtl") {
      await soft
        .poll(
          async () => {
            const m = await measureFirstLine(text, card);
            return m.rightGap - m.leftGap;
          },
          { timeout: 5_000 },
        )
        .toBeLessThan(0);
    } else {
      await soft
        .poll(
          async () => {
            const m = await measureFirstLine(text, card);
            return m.leftGap - m.rightGap;
          },
          { timeout: 5_000 },
        )
        .toBeLessThan(0);
    }
  }
  const side = async () => {
    const r = await row.boundingBox();
    const c = await row.getByTestId("question-form-option-control").boundingBox();
    if (!r || !c) throw new Error("option is not visible");
    return c.x + c.width / 2 - (r.x + r.width / 2);
  };
  if (direction === "rtl") await soft.poll(side, { timeout: 5_000 }).toBeGreaterThan(0);
  else await soft.poll(side, { timeout: 5_000 }).toBeLessThan(0);
}

async function withQuestion(page: Page, action: () => Promise<void>) {
  const session = await seedMockAgentWorkspace({
    repoPrefix: "question-rtl-",
    title: "Question RTL e2e",
    initialPrompt: "Emit synthetic questions: right-to-left.",
  });
  try {
    await openAgentRoute(page, session);
    await waitForQuestionPrompt(page, 120_000);
    await action();
  } finally {
    await session.cleanup();
  }
}

async function checkHebrew({ page }: { page: Page }) {
  await withQuestion(page, () => checkQuestion(page, 1, "rtl"));
}

async function checkTypedAnswer(page: Page) {
  await expectCurrentQuestion(page, { index: 1, total: 4, question: questions[0].question });
  await fillQuestionAnswer(page, { question: questions[0].question, answer: "תשובה בעברית" });
  const input = page
    .getByTestId("question-form-card")
    .first()
    .getByRole("textbox", { name: questions[0].question });
  await soft
    .poll(() => input.evaluate((el) => getComputedStyle(el).direction), { timeout: 5_000 })
    .toBe("rtl");
}

test.describe("Question form right-to-left text", () => {
  test.setTimeout(180_000);
  test("Hebrew question and options render right-to-left", checkHebrew);
  test("Arabic questions that start with a Latin word or inline code render right-to-left", async ({
    page,
  }) => {
    await withQuestion(page, async () => {
      await checkQuestion(page, 2, "rtl");
      await checkQuestion(page, 3, "rtl");
    });
  });
  test("English question and options stay left-to-right", async ({ page }) => {
    await withQuestion(page, () => checkQuestion(page, 4, "ltr"));
  });
  test("typed answer follows the typed text direction", async ({ page }) => {
    await withQuestion(page, () => checkTypedAnswer(page));
  });
  test.describe("phone", () => {
    test.use({ viewport: { width: 390, height: 844 } });
    test("Hebrew question and options stay right-to-left at phone width", checkHebrew);
  });
});
