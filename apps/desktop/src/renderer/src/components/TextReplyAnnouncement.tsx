import { useEffect, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import type { TextMessage } from "../lib/textThreads";

function messageForOutcome(reply: TextMessage, inspection: boolean) {
  if (inspection) {
    if (reply.status === "complete") return "Image check complete.";
    if (reply.status === "stopped") return "Image check stopped.";
    if (reply.status === "failed") return "Image check failed. Details are in the reply.";
  }
  const partial = !!(reply.content.trim() || reply.reasoning || reply.generatedImage);
  if (reply.metrics?.finishReason === "length") {
    if (reply.status === "complete") return "Reply reached the output limit. Partial reply available.";
    if (reply.status === "failed") return "The model reached the output limit before finishing an answer.";
  }
  if (reply.status === "complete") return "Reply ready.";
  if (reply.status === "stopped") return partial ? "Response stopped. Partial reply available." : "Response stopped.";
  if (reply.status === "failed") return partial ? "Response incomplete. Partial reply available." : "Response failed. Details are in the reply.";
  return "";
}

export function TextReplyAnnouncement({ jobId, inspectionMessageId, comparisonReplyId, messages, conversation, root, paneName }: {
  jobId: string | null;
  inspectionMessageId?: string;
  comparisonReplyId?: string;
  messages: TextMessage[];
  conversation: RefObject<HTMLDivElement | null>;
  root: HTMLDivElement | null;
  paneName?: string;
}) {
  const active = useRef<{ jobId: string; inspectionMessageId?: string } | undefined>(undefined);
  const comparison = useRef<{ id: string; announced: boolean } | undefined>(undefined);
  const [announcement, setAnnouncement] = useState("");

  useEffect(() => {
    const previous = active.current;
    if (comparison.current?.id !== comparisonReplyId) {
      comparison.current = comparisonReplyId ? { id: comparisonReplyId, announced: false } : undefined;
      setAnnouncement("");
    }
    if (jobId) {
      if (previous?.jobId !== jobId) setAnnouncement("");
      active.current = { jobId, inspectionMessageId };
      return;
    }
    const pendingComparison = !previous && comparison.current && !comparison.current.announced ? comparison.current : undefined;
    if (!previous && !pendingComparison) return;
    const inspection = previous?.inspectionMessageId;
    const replyId = inspection ?? pendingComparison?.id;
    const reply = replyId ? messages.find(message => message.id === replyId)
      : messages.find(message => message.jobId === previous?.jobId);
    if (!reply) { active.current = undefined; return; }
    if (pendingComparison && !reply.status) return;
    const feed = conversation.current;
    const rowSelector = `[data-chat-message="${CSS.escape(reply.id)}"]`;
    // Reasoning is the only readable output if generation stopped before an answer.
    const pendingSection = !reply.content.trim() && !reply.generatedImage && reply.reasoning
      ? ".text-reasoning[open]" : ".text-message-content";
    const announce = () => {
      if (feed?.querySelector(`${rowSelector} ${pendingSection} [data-chat-markdown-formatting]`)) return false;
      active.current = undefined;
      if (pendingComparison) pendingComparison.announced = true;
      const outcome = messageForOutcome(reply, !!inspection);
      setAnnouncement(outcome && paneName ? `${paneName}. ${outcome}` : outcome);
      return true;
    };
    if (announce() || !feed) return;
    const observer = new MutationObserver(() => {
      if (announce()) observer.disconnect();
    });
    observer.observe(feed, { childList: true, subtree: true });
    return () => observer.disconnect();
  }, [comparisonReplyId, conversation, inspectionMessageId, jobId, messages, paneName]);

  // Compact split chat hides the inactive pane, including its accessibility tree.
  return root && createPortal(<span role="status" aria-label="Reply status" aria-atomic="true">{announcement}</span>, root);
}
