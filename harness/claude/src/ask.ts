export type Question = {
  question: string;
  header?: string;
  multiSelect?: boolean;
  options: { label: string; description?: string }[];
};

const keyOf = (index: number) => `q${index}`;
const otherKeyOf = (index: number) => `q${index}_other`;
const OTHER_MAX = 2000;

export const questionsOf = (input: Record<string, unknown>): Question[] | undefined => {
  const questions = input.questions;
  if (!Array.isArray(questions) || questions.length === 0) return undefined;
  const texts = new Set<string>();
  for (const q of questions as Question[]) {
    if (typeof q?.question !== "string" || !Array.isArray(q.options) || q.options.length === 0) {
      return undefined;
    }
    if (texts.has(q.question)) return undefined;
    texts.add(q.question);
    for (const option of q.options) {
      if (typeof option?.label !== "string" || option.label === "") return undefined;
    }
  }
  return questions as Question[];
};

export const formOf = (questions: readonly Question[]) => {
  const properties: Record<string, unknown> = {};
  for (const [index, q] of questions.entries()) {
    const options = q.options.map((o) => ({
      const: o.label,
      title: o.label,
      ...(o.description ? { description: o.description } : {}),
    }));
    properties[keyOf(index)] =
      q.multiSelect === true
        ? {
            type: "array",
            title: q.header ?? q.question,
            description: q.question,
            items: { anyOf: options },
          }
        : {
            type: "string",
            title: q.header ?? q.question,
            description: q.question,
            oneOf: options,
          };
    properties[otherKeyOf(index)] = {
      type: "string",
      title: "Other",
      description: "Your own answer, if none of the choices fits",
      maxLength: OTHER_MAX,
    };
  }
  return {
    message:
      questions.length === 1 ? (questions[0] as Question).question : "Claude has some questions",
    requestedSchema: {
      type: "object",
      properties,
    },
  };
};

export const answersOf = (
  questions: readonly Question[],
  content: Record<string, unknown> | null | undefined,
): Record<string, string> => {
  const answers: Record<string, string> = {};
  for (const [index, q] of questions.entries()) {
    const value = content?.[keyOf(index)];
    const written = content?.[otherKeyOf(index)];
    const other = typeof written === "string" ? written.trim().slice(0, OTHER_MAX) : "";
    if (Array.isArray(value)) {
      const labels = [...value.map(String), ...(other === "" ? [] : [other])];
      if (labels.length > 0) answers[q.question] = labels.join(", ");
    } else if (other !== "") {
      answers[q.question] = other;
    } else if (typeof value === "string" && value !== "") {
      answers[q.question] = value;
    }
  }
  return answers;
};
