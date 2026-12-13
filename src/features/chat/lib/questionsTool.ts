import { z } from "zod";
import { MCPInputRequiredError } from "@tanstack/ai-mcp";
import { HelpCircle } from "lucide-react";
import type { ContentPart } from "@tanstack/ai";
import type { Tool, ToolContext } from "@/shared/types/chat";
import type {
  ElicitationPrimitiveSchema,
  ElicitationResult,
  ElicitationValue,
  FormElicitation,
  QuestionPresentation,
} from "@/shared/types/elicitation";
import { outputText } from "@/shared/lib/messages";
import { toolPreviewList } from "@/shared/lib/toolPreview";
import { validateElicitationForm } from "./elicitationForm";

const FORM_MAX_QUESTIONS = 3;
const CAROUSEL_MAX_QUESTIONS = 10;

export const questionsInputSchema = z
  .strictObject({
    message: z.string().describe("Why the answers matter, briefly.").optional(),
    questions: z
      .array(
        z.strictObject({
          id: z.string().trim().min(1).describe('Answer key, such as "audience".'),
          label: z.string().trim().min(1).describe("The question, self-contained."),
          description: z.string().describe("Helper text about the decision.").optional(),
          type: z
            .enum(["text", "number", "boolean", "select", "multi_select"])
            .describe(
              "select picks one of the options, multi_select several; text, number and boolean take free entry.",
            ),
          options: z
            .array(
              z.strictObject({
                label: z.string().trim().min(1),
                value: z.string().trim().min(1).describe("Answer value; defaults to the label.").optional(),
                description: z.string().describe("Its impact or tradeoff.").optional(),
                recommended: z.boolean().describe("Marks the option without selecting it; put it first.").optional(),
              }),
            )
            .describe(
              "Required for select and multi_select: 2–4 options. The form adds a written answer; never add Other.",
            )
            .optional(),
          allow_other: z.boolean().describe("For select and multi_select: false allows only the options.").optional(),
          required: z.boolean().describe("Only when the task cannot go on without it.").optional(),
        }),
      )
      .min(1)
      .max(CAROUSEL_MAX_QUESTIONS),
  })
  .superRefine(({ questions }, ctx) => {
    const ids = new Set<string>();
    questions.forEach((q, index) => {
      const issue = (message: string) => ctx.addIssue({ code: "custom", path: ["questions", index], message });
      if (ids.has(q.id)) issue(`Duplicate question id: ${q.id}.`);
      ids.add(q.id);
      const choice = q.type === "select" || q.type === "multi_select";
      if (!choice && q.options?.length)
        issue(`Question ${q.id} is a ${q.type} question: only select and multi_select take options.`);
      if (q.options && new Set(q.options.map(optionValue)).size !== q.options.length)
        issue("Use unique option labels or values.");
      if (q.type === "select" && (q.options?.filter((option) => option.recommended).length ?? 0) > 1)
        issue("Recommend at most one option for a single-choice question.");
    });
  });

type QuestionsInput = z.infer<typeof questionsInputSchema>;
type QuestionOption = NonNullable<QuestionsInput["questions"][number]["options"]>[number];

/** An option answers with its value, or with its label when it has none. */
const optionValue = (option: QuestionOption) => option.value ?? option.label;

export function questionRequest(input: QuestionsInput): FormElicitation {
  const properties: Record<string, ElicitationPrimitiveSchema> = Object.create(null);
  const fields: Record<string, QuestionPresentation> = Object.create(null);
  const required: string[] = [];
  for (const q of input.questions) {
    const common = { title: q.label, ...(q.description ? { description: q.description } : {}) };
    const allowOther = q.allow_other !== false;
    const choices = q.options?.map((option) => ({ ...option, value: optionValue(option) }));
    const options = choices?.map((option) => ({ const: option.value, title: option.label })) ?? [];
    // A choice without options is still answerable in writing; rejecting it sent models into retry loops.
    const type = (q.type === "select" || q.type === "multi_select") && !options.length ? "text" : q.type;
    switch (type) {
      case "boolean":
        properties[q.id] = { ...common, type: "boolean" };
        break;
      case "number":
        properties[q.id] = { ...common, type: "number" };
        break;
      case "select":
        properties[q.id] = { ...common, type: "string", ...(!allowOther && { oneOf: options }) };
        fields[q.id] = { options: choices, allowOther };
        break;
      case "multi_select":
        properties[q.id] = { ...common, type: "array", items: allowOther ? { type: "string" } : { anyOf: options } };
        fields[q.id] = { options: choices, allowOther };
        break;
      default:
        properties[q.id] = { ...common, type: "string" };
    }
    if (q.required) required.push(q.id);
  }
  return {
    message: input.message?.trim() || "",
    requestedSchema: { type: "object", properties, ...(required.length ? { required } : {}) },
    presentation: {
      kind: "questions",
      fieldOrder: input.questions.map((q) => q.id),
      fields,
      // More questions than fit one form go one at a time, with a review before submitting.
      ...(input.questions.length > FORM_MAX_QUESTIONS ? { layout: "carousel" as const } : {}),
    },
  };
}

function errorResult(error: string, context?: ToolContext): ContentPart[] {
  context?.setError?.({ code: "QUESTIONS_ERROR", message: error });
  return [{ type: "text", content: JSON.stringify({ success: false, error }) }];
}

const resultSchema = z.discriminatedUnion("answered", [
  z.object({
    answered: z.literal(true),
    answers: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.array(z.string())])),
  }),
  z.object({ answered: z.literal(false), action: z.enum(["decline", "cancel"]) }),
]);

function readResult(result?: ContentPart[]) {
  if (!result) return null;
  try {
    return resultSchema.safeParse(JSON.parse(outputText(result))).data ?? null;
  } catch {
    return null;
  }
}

function answerLabel(value: ElicitationValue, options?: QuestionsInput["questions"][number]["options"]): string {
  const label = (value: string) => {
    const option = Array.isArray(options)
      ? options.find((option) => (option?.value ?? option?.label) === value)
      : undefined;
    return typeof option?.label === "string" ? option.label : value;
  };
  return typeof value === "boolean"
    ? value
      ? "Yes"
      : "No"
    : Array.isArray(value)
      ? value.map(label).join(", ")
      : label(String(value));
}

// Answers are plain text, even when they contain Markdown or an Inline UI fence.
const escapeMarkdown = (value: string) => value.replace(/[\r\n]+/g, " ").replace(/[\\`*_{}[\]()<>#+.!|~$-]/g, "\\$&");

/** Core chat tool. The form shares controls with Inline UI; interrupts own its lifecycle. */
export const ASK_QUESTIONS_TOOL: Tool = {
  name: "ask_questions",
  description: `Ask the user for missing information that materially changes the result, preferably in one question. Ask everything you need in one call: up to ${FORM_MAX_QUESTIONS} questions share a form, and up to ${CAROUSEL_MAX_QUESTIONS}, when truly needed, come one at a time. Give select and multi_select questions 2–4 options with short tradeoffs, and recommend at most one. Make routine decisions yourself and proceed when the request is clear. Returns the answers, or that the user skipped or cancelled.`,
  inputSchema: questionsInputSchema,
  display: {
    header: (args, state) => {
      const questions = (Array.isArray(args?.questions) ? args.questions : []).filter(
        (q) => q && typeof q === "object",
      );
      const result = readResult(state.result);
      return {
        icon: HelpCircle,
        label: state.error
          ? "Question failed"
          : state.running
            ? "Waiting for answer…"
            : result?.answered
              ? "Answers received"
              : result
                ? result.action === "decline"
                  ? "Questions skipped"
                  : "Questions cancelled"
                : questions.length > 1
                  ? "Asked questions"
                  : "Asked a question",
        preview: result?.answered
          ? toolPreviewList(
              Object.entries(result.answers).map(([id, value]) =>
                answerLabel(value, questions.find((q) => q.id === id)?.options),
              ),
              "answers",
            )
          : result
            ? null
            : toolPreviewList(
                questions.map((q) => q.label),
                "questions",
              ),
      };
    },
    input: () => [],
    output: (parts, args) => {
      const result = readResult(parts);
      if (!result) return { code: outputText(parts), language: "text", name: "Result" };
      if (!result.answered)
        return {
          code: result.action === "decline" ? "Questions skipped." : "Questions cancelled.",
          language: "markdown",
        };
      // Calls saved before the layout followed the question count still name one.
      const { layout: _layout, ...current } = args ?? {};
      const questions = questionsInputSchema.safeParse(current).data?.questions ?? [];
      const lines = Object.entries(result.answers).map(([id, value]) => {
        const question = questions.find((q) => q.id === id);
        return `**${escapeMarkdown(question?.label ?? id)}**  \n${escapeMarkdown(answerLabel(value, question?.options))}`;
      });
      return { code: lines.join("\n\n") || "No optional answers supplied.", language: "markdown", name: "Answers" };
    },
  },
  execute: async (args, execution) => {
    const context = execution?.context;
    context?.signal?.throwIfAborted();
    if (!context?.elicit && !context?.interruptible)
      return errorResult(
        "Structured questions aren't available in this context — ask in plain chat text instead.",
        context,
      );
    const parsed = questionsInputSchema.safeParse(args);
    if (!parsed.success) return errorResult(parsed.error.issues[0].message, context);
    const request = questionRequest(parsed.data);
    if (context.interruptible && !context.inputResponse) throw new MCPInputRequiredError("form", request);
    const result: ElicitationResult = context.inputResponse
      ? context.inputResponse.status === "cancelled"
        ? { action: "cancel" }
        : (context.inputResponse.payload as ElicitationResult)
      : await context.elicit!(request);
    if (!result || !["accept", "decline", "cancel"].includes(result.action))
      return errorResult("Invalid question response.", context);
    if (result.action !== "accept")
      return [{ type: "text", content: JSON.stringify({ answered: false, action: result.action }) }];
    const content = result.content ?? {};
    if (typeof content !== "object" || Array.isArray(content)) return errorResult("Invalid question answers.", context);
    const properties = request.requestedSchema!.properties;
    // Validate resumed answers too, so stale or malformed responses cannot bypass the form.
    for (const [id, value] of Object.entries(content)) {
      const schema = properties[id];
      if (
        !Object.hasOwn(properties, id) ||
        !schema ||
        (schema.type === "array"
          ? !Array.isArray(value) || value.some((item) => typeof item !== "string")
          : typeof value !== schema.type)
      ) {
        return errorResult(`Invalid answer for ${id}.`, context);
      }
    }
    const draft = Object.fromEntries(
      Object.entries(content).map(([id, value]) => [id, typeof value === "number" ? String(value) : value]),
    );
    const validation = validateElicitationForm(request.requestedSchema!, draft);
    if (validation.errors) return errorResult(Object.values(validation.errors)[0], context);
    return [{ type: "text", content: JSON.stringify({ answered: true, answers: validation.content ?? {} }) }];
  },
};
