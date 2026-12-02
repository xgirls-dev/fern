import { useCallback, useEffect, useMemo, useRef, useState } from "react";

function stripMarkdownForSpeech(raw: string): string {
  return raw
    .replace(/```[\s\S]*?```/g, " Code snippet omitted. ")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/[*_~>]+/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 4000);
}

export function useVoiceMode() {
  const [enabled, setEnabled] = useState(false);
  const [speaking, setSpeaking] = useState(false);
  const lastSpokenId = useRef<string | null>(null);

  const stopSpeaking = useCallback(() => {
    try {
      if (typeof window !== "undefined" && "speechSynthesis" in window) {
        window.speechSynthesis.cancel();
      }
    } catch {
      // Ignore synthesis cancel errors in headless environments.
    }
    setSpeaking(false);
  }, []);

  useEffect(() => stopSpeaking, [stopSpeaking]);

  const toggle = useCallback((currentLastMessageId?: string | null) => {
    setEnabled((prev) => {
      if (prev) {
        stopSpeaking();
        return false;
      }
      if (currentLastMessageId) {
        lastSpokenId.current = currentLastMessageId;
      }
      return true;
    });
  }, [stopSpeaking]);

  const markSpoken = useCallback((messageId: string | null) => {
    if (messageId) lastSpokenId.current = messageId;
  }, []);

  const speakReply = useCallback(
    (messageId: string, content: string, onDone?: () => void) => {
      if (!enabled || !content.trim() || lastSpokenId.current === messageId) return;
      if (typeof window === "undefined" || !("speechSynthesis" in window)) return;
      const clean = stripMarkdownForSpeech(content);
      if (!clean) return;
      lastSpokenId.current = messageId;
      try {
        window.speechSynthesis.cancel();
        const utterance = new SpeechSynthesisUtterance(clean);
        utterance.rate = 1.02;
        utterance.onstart = () => setSpeaking(true);
        utterance.onend = () => {
          setSpeaking(false);
          onDone?.();
        };
        utterance.onerror = () => setSpeaking(false);
        setSpeaking(true);
        window.speechSynthesis.speak(utterance);
      } catch {
        setSpeaking(false);
      }
    },
    [enabled],
  );

  return useMemo(
    () => ({ enabled, speaking, toggle, setEnabled, markSpoken, stopSpeaking, speakReply }),
    [enabled, markSpoken, speakReply, speaking, stopSpeaking, toggle],
  );
}
