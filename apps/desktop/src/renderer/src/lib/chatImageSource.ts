import { messageImages, type GeneratedChatImage, type TextMessage, type TextThread } from "./textThreads";
import type { ImageRecord } from "./types";

export interface ChatImageSource {
  threadId: string;
  image: GeneratedChatImage;
  ordinal: number;
  reply: TextMessage;
  prompt?: string;
  visibleMessageId?: string;
  versionLabel?: string;
}

export interface ChatImageSourceRequest {
  source: ChatImageSource;
  record: ImageRecord;
}

/** Match file identity within the originating chat. Prefer the conversation currently on screen. */
export function indexChatImageSources(thread: TextThread): Map<string, ChatImageSource> {
  const sources = new Map<string, ChatImageSource>();
  const add = (reply: TextMessage, prompt: string | undefined, versionLabel?: string, visibleMessageId?: string) => {
    messageImages(reply).forEach((image, index) => {
      if (!sources.has(image.name)) {
        sources.set(image.name, { threadId: thread.id, image, ordinal: index + 1, prompt, reply, visibleMessageId, versionLabel });
      }
    });
  };

  for (const { messages, label } of [{ messages: thread.messages, label: undefined }, ...(thread.versions ?? [])]) {
    let prompt: string | undefined;
    for (const message of messages) {
      if (message.role === "user") prompt = message.content;
      else add(message, prompt, label, label === undefined ? message.id : undefined);
    }
    prompt = undefined;
    for (const message of messages) {
      if (message.role === "user") {
        prompt = message.content;
        for (const previous of message.promptAlternatives ?? []) {
          if (!previous.response) continue;
          add(previous.response, previous.content, label ?? "Earlier prompt");
          for (const alternative of previous.response.alternatives ?? []) add(alternative, previous.content, label ?? "Earlier prompt");
        }
      } else {
        for (const alternative of message.alternatives ?? []) add(alternative, prompt, label ?? "Earlier response");
      }
    }
  }
  return sources;
}
