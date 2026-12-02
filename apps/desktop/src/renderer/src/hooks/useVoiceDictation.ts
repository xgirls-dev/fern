import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { transcribeVoiceAudio } from "../lib/api";
import { notify } from "../lib/notifications";

interface SpeechRecognitionAlternativeLike {
  transcript: string;
}

interface SpeechRecognitionResultLike {
  isFinal: boolean;
  0: SpeechRecognitionAlternativeLike;
}

interface SpeechRecognitionEventLike {
  results: ArrayLike<SpeechRecognitionResultLike>;
}

interface SpeechRecognitionLike {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  onresult: ((event: SpeechRecognitionEventLike) => void) | null;
  onerror: ((event: { error?: string }) => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
}

function getSpeechRecognitionCtor(): (new () => SpeechRecognitionLike) | null {
  const win = window as unknown as {
    SpeechRecognition?: new () => SpeechRecognitionLike;
    webkitSpeechRecognition?: new () => SpeechRecognitionLike;
  };
  return win.SpeechRecognition ?? win.webkitSpeechRecognition ?? null;
}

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
  const [recording, setRecording] = useState(false);
  const [transcribing, setTranscribing] = useState(false);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const streamRef = useRef<MediaStream | null>(null);
  const recognitionRef = useRef<SpeechRecognitionLike | null>(null);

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
    if (recognitionRef.current) {
      recognitionRef.current.onresult = null;
      recognitionRef.current.onerror = null;
      recognitionRef.current.onend = null;
      try {
        recognitionRef.current.stop();
      } catch {
        // Ignore stop errors during unmount.
      }
      recognitionRef.current = null;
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
    if (recognitionRef.current) {
      try {
        recognitionRef.current.stop();
      } catch {
        // Ignore stop errors.
      }
      recognitionRef.current = null;
      setRecording(false);
      return;
    }
    if (recorderRef.current && recorderRef.current.state !== "inactive") {
      recorderRef.current.stop();
    }
    setRecording(false);
  }, []);

  const start = useCallback(async () => {
    if (recording || transcribing || startingRef.current) return;
    startingRef.current = true;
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
    } catch {
      streamRef.current?.getTracks().forEach((track) => track.stop());
      streamRef.current = null;
      recorderRef.current = null;
      // Fallback to browser SpeechRecognition when MediaRecorder/Whisper isn't available.
      const SpeechCtor = getSpeechRecognitionCtor();
      if (!SpeechCtor) {
        notify("Microphone permission or a local audio input device is required for voice dictation.", "error");
        return;
      }
      const recognition = new SpeechCtor();
      recognition.continuous = false;
      recognition.interimResults = false;
      recognition.lang = navigator.language || "en-US";
      recognition.onresult = (event) => {
        if (!mountedRef.current) return;
        const text = Array.from(event.results)
          .map((res) => res[0]?.transcript ?? "")
          .join(" ")
          .trim();
        if (text) onTranscript(text);
      };
      recognition.onerror = (event) => {
        if (!mountedRef.current) return;
        setRecording(false);
        const code = event?.error;
        if (code && code !== "aborted" && code !== "no-speech") {
          notify(`Speech recognition error (${code}). Check microphone permissions.`, "error");
        }
      };
      recognition.onend = () => {
        recognitionRef.current = null;
        if (mountedRef.current) setRecording(false);
      };
      recognitionRef.current = recognition;
      recognition.start();
      setRecording(true);
    } finally {
      startingRef.current = false;
    }
  }, [onTranscript, recording, transcribing]);

  const toggle = useCallback(() => {
    if (recording) stop();
    else void start();
  }, [recording, start, stop]);

  return useMemo(
    () => ({ recording, transcribing, start, toggle, stop }),
    [recording, start, stop, toggle, transcribing],
  );
}
