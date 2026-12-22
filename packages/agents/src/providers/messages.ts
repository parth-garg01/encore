import type { Message } from "@future-agi/omega-core";

export function messageText(message: Message): string {
  return contentText(message.content);
}

/** Text of a message or response content: a string, or the text parts of a part list. */
export function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part: unknown) =>
        part !== null && typeof part === "object" && "text" in part && typeof part.text === "string" ? part.text : "",
      )
      .filter((t) => t.length > 0)
      .join("\n");
  }
  return "";
}

/** The text of the last user message (the workflow step input, i.e. the role prompt). */
export function userPrompt(messages: readonly Message[]): string {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i];
    if (m !== undefined && m.role === "user") return messageText(m);
  }
  throw new Error("request has no user message");
}
