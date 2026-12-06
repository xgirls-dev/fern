import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { transcribeVoiceAudio } from "../lib/api";
import { notify } from "../lib/notifications";

function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => {
      const result = typeof reader.result === "string" ? reader.result : "";
      const comma = result.indexOf(",");
      resolve(comma >= 0 ? result.slice(comma + 1) : result);
    };
    reader.onerror = () => reject(reader.error ?? new Error("Could not encode audio clip."));
    reader.readAsDataURL(blob);
  });
}

export function useVoiceDictation(onTranscript: (text: string) => void) {
  const [opening, setOpening] = useState(false);
  const [recording, setRecording] = useState(false);
  const [transcribing, setTranscribing] = useState(false);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const streamRef = useRef<MediaStream | null>(null);

  const mountedRef = useRef(true);
  const startingRef = useRef(false);

  const cleanup = useCallback(() => {
    mountedRef.current = false;
    if (recorderRef.current) {
      recorderRef.current.ondataavailable = null;
      recorderRef.current.onstop = null;
      try {
        if (recorderRef.current.state !== "inactive") recorderRef.current.stop();
      } catch {
        // Ignore stop errors during unmount.
      }
      recorderRef.current = null;
    }
    streamRef.current?.getTracks().forEach((track) => track.stop());
    streamRef.current = null;
    chunksRef.current = [];
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return cleanup;
  }, [cleanup]);

  const stop = useCallback(() => {
    if (recorderRef.current && recorderRef.current.state !== "inactive") {
      recorderRef.current.stop();
    }
    setRecording(false);
  }, []);

  const start = useCallback(async () => {
    if (recording || transcribing || startingRef.current) return;
    startingRef.current = true;
    setOpening(true);
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (!mountedRef.current) {
        stream.getTracks().forEach((track) => track.stop());
        return;
      }
      streamRef.current = stream;
      chunksRef.current = [];
      const mimeType = MediaRecorder.isTypeSupported("audio/webm;codecs=opus")
        ? "audio/webm;codecs=opus"
        : "audio/webm";
      const recorder = new MediaRecorder(stream, { mimeType });
      recorderRef.current = recorder;

      recorder.ondataavailable = (event) => {
        if (event.data.size > 0) chunksRef.current.push(event.data);
      };
      recorder.onstop = () => {
        const blob = new Blob(chunksRef.current, { type: mimeType });
        chunksRef.current = [];
        streamRef.current?.getTracks().forEach((track) => track.stop());
        streamRef.current = null;
        recorderRef.current = null;
        if (!mountedRef.current || blob.size < 256) return;
        setTranscribing(true);
        void blobToBase64(blob)
          .then((b64) => transcribeVoiceAudio(b64, mimeType))
          .then((res) => {
            if (!mountedRef.current) return;
            if (res.text?.trim()) {
              onTranscript(res.text.trim());
            } else {
              notify("No speech detected in recording.", "info");
            }
          })
          .catch((error) => {
            if (!mountedRef.current) return;
            notify(
              error instanceof Error ? error.message : "Could not transcribe voice input.",
              "error",
            );
          })
          .finally(() => {
            if (mountedRef.current) setTranscribing(false);
          });
      };

      recorder.start();
      setRecording(true);
    } catch (error) {
      streamRef.current?.getTracks().forEach((track) => track.stop());
      streamRef.current = null;
      recorderRef.current = null;
      if (!mountedRef.current) return;
      const name = error instanceof Error ? error.name : "";
      const message = name === "NotAllowedError" ? "Allow microphone access in system settings to use local dictation."
        : name === "NotFoundError" ? "Connect a microphone to use local dictation."
        : "Could not start local dictation. Check your microphone and try again.";
      notify(message, "error");
    } finally {
      startingRef.current = false;
      if (mountedRef.current) setOpening(false);
    }
  }, [onTranscript, recording, transcribing]);

  const toggle = useCallback(() => {
    if (recording) stop();
    else void start();
  }, [recording, start, stop]);

  return useMemo(
    () => ({ opening, recording, transcribing, start, toggle, stop }),
    [opening, recording, start, stop, toggle, transcribing],
  );
}
