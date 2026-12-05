import { useCallback, useEffect, useRef, useState } from "react";
import { getApiBaseUrl, resolveAssetUrl } from "../lib/api";
import { clearTtsReferences, readTtsReference, validateTtsReference, writeTtsReference } from "../lib/ttsReferenceStorage";
import { createAudioThread, loadAudioThreads, saveAudioThreads, type AudioOutput, type AudioThread, type AudioThreadWorkspace, type QwenTtsModel } from "../lib/ttsThreads";

export interface TtsModelStatus {
  id: QwenTtsModel;
  label: string;
  kind: "custom_voice" | "base" | "voice_design";
  installed: boolean;
  ready?: boolean;
  bytes?: number | null;
  minimumFreeBytes?: number;
  downloadIncludes?: string[];
}
interface TtsDeviceAvailability {
  state: "checking" | "checked" | "failed";
  reasons: Record<"GPU" | "CPU", string | null>;
}
interface TtsStatus { deviceAvailability?: TtsDeviceAvailability | null; startedAt?: number | null; finishedAt?: number | null; diagnostics?: string[]; phase?: string | null; setupUnavailableReason?: string | null; outputs?: string[] | null }
interface TtsStatus { id: string | null; threadId: string | null; model: QwenTtsModel | null; status: "idle" | "setting_up" | "running" | "stopping" | "stopped" | "complete" | "failed"; operation: "setup" | "generate" | null; logs: string[]; output: (Omit<AudioOutput, "prompt" | "createdAt"> & { createdAt?: number }) | null; error: string | null; models: TtsModelStatus[]; environmentReady: boolean }

function validateStatus(value: TtsStatus): TtsStatus {
  if (!value || !Array.isArray(value.models) || !Array.isArray(value.logs) || typeof value.status !== "string")
    throw new Error("The audio service returned an invalid status. Restart Fern and try again.");
  return value;
}

const blankStatus: TtsStatus = { id: null, threadId: null, model: null, status: "idle", operation: null, logs: [], output: null, error: null, models: [], environmentReady: false };
const PENDING_JOB_KEY = "fern-qwen3-tts-pending:v1";
const INTERRUPTED_TAKE = "The audio job was interrupted before the take was saved. Your script is still available.";
interface PendingAudioJob {
  id: string; threadId: string; text: string; model: QwenTtsModel; language: string;
  speaker: string; instruction: string; designInstruction: string; referenceText: string;
  referenceFileName?: string; device: "AUTO" | "CPU" | "GPU";
}
interface AudioConnection { ready: boolean; url: string }
function loadPendingJob(): PendingAudioJob | null {
  try {
    const value = JSON.parse(localStorage.getItem(PENDING_JOB_KEY) ?? "null") as PendingAudioJob | null;
    return value && typeof value.id === "string" && /^(?:\d{13}|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/.test(value.id) &&
      typeof value.threadId === "string" && typeof value.text === "string" ? value : null;
  } catch { return null; }
}

class TtsRequestError extends Error {
  constructor(message: string, readonly status: number, readonly code?: string) { super(message); }
}

async function request<T>(path: string, body?: object): Promise<T> {
  const response = await fetch(`${resolveAssetUrl("/api/tts/status").replace("/api/tts/status", path)}`, {
    method: body ? "POST" : "GET",
    headers: body ? { "Content-Type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
    signal: body ? undefined : AbortSignal.timeout(12_000),
  });
  const data = await response.json().catch(() => ({ error: "The TTS service returned an unreadable response." }));
  if (!response.ok) throw new TtsRequestError(data.error || "Qwen3-TTS request failed.", response.status, data.errorCode);
  return data as T;
}

export function useQwen3Tts(apiReady: boolean, computeDevice: "GPU" | "CPU" = "GPU", active = true) {
  const apiUrl = getApiBaseUrl();
  const connection = useRef<AudioConnection>({ ready: apiReady, url: apiUrl });
  if (connection.current.ready !== apiReady || connection.current.url !== apiUrl)
    connection.current = { ready: apiReady, url: apiUrl };
  const [workspace, setWorkspace] = useState<AudioThreadWorkspace>(loadAudioThreads);
  const workspaceRef = useRef(workspace);
  workspaceRef.current = workspace;
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const workspaceDirty = useRef(false);
  const pendingJob = useRef<PendingAudioJob | null>(loadPendingJob());
  const admittingJob = useRef<string | null>(null);
  const [status, setStatus] = useState<TtsStatus>(blankStatus);
  const [availableOutputs, setAvailableOutputs] = useState<Set<string> | null>(null);
  const [busy, setBusy] = useState(false);
  const requestActive = useRef(false);
  const stopRequest = useRef<string | null>(null);
  const [stoppingJobId, setStoppingJobId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [statusFailure, setStatusFailure] = useState<{ service: AudioConnection; message: string; code?: string } | null>(null);
  const currentFailure = statusFailure?.service === connection.current ? statusFailure : null;
  const statusError = currentFailure?.message ?? null;
  const savePending = currentFailure?.code === "speech-save-pending";
  const [statusConnection, setStatusConnection] = useState<AudioConnection | null>(null);
  const hasLoadedStatus = useRef(false);
  const statusLoaded = apiReady && statusConnection === connection.current;
  const isCurrentConnection = useCallback((service: AudioConnection) =>
    service.ready && connection.current === service && getApiBaseUrl() === service.url, []);
  const [recoveredTake, setRecoveredTake] = useState<{ jobId: string; threadId: string; name: string } | null>(null);
  const [takeToReveal, setTakeToReveal] = useState<{ threadId: string; name: string; token: number } | null>(null);
  const revealToken = useRef(0);
  const revealTake = useCallback((threadId: string, name: string) => {
    setTakeToReveal({ threadId, name, token: ++revealToken.current });
  }, []);
  const acknowledgeTakeReveal = useCallback((token: number) => {
    setTakeToReveal((current) => current?.token === token ? null : current);
  }, []);
  // An absent key still needs a read. A null entry records that the clip is absent or was removed.
  const [referenceFiles, setReferenceFiles] = useState<Partial<Record<string, File | null>>>({});
  const referenceRevisions = useRef(new Map<string, number>());
  const editingReferences = useRef(new Set<string>());
  const [referenceEdits, setReferenceEdits] = useState(new Set<string>());
  const [referenceIssue, setReferenceIssue] = useState<{ threadId: string; message: string } | null>(null);
  const activeThread = workspace.threads.find((thread) => thread.id === workspace.activeId) ?? workspace.threads[0];
  const referenceLoading = !Object.hasOwn(referenceFiles, activeThread.id);
  const storedReference = referenceFiles[activeThread.id];
  const expectedName = activeThread.referenceFileName;
  const referenceFile = storedReference && (expectedName === undefined || storedReference.name === expectedName) ? storedReference : null;
  const missingReferenceName = !referenceLoading && !referenceFile ? expectedName : null;
  const referenceSaving = referenceEdits.has(activeThread.id);

  const flushWorkspace = useCallback(() => {
    if (saveTimer.current) clearTimeout(saveTimer.current);
    saveTimer.current = null;
    if (!workspaceDirty.current) return true;
    try {
      saveAudioThreads(workspaceRef.current);
      workspaceDirty.current = false;
      return true;
    } catch {
      setError("Could not save audio threads. Free local storage before closing Fern.");
      return false;
    }
  }, []);

  const commit = useCallback((update: (current: AudioThreadWorkspace) => AudioThreadWorkspace) => {
    const next = update(workspaceRef.current);
    workspaceRef.current = next;
    setWorkspace(next);
    workspaceDirty.current = true;
    if (saveTimer.current) clearTimeout(saveTimer.current);
    saveTimer.current = setTimeout(flushWorkspace, 250);
  }, [flushWorkspace]);

  useEffect(() => {
    if (!referenceLoading) return;
    const id = activeThread.id;
    const revision = referenceRevisions.current.get(id);
    let cancelled = false;
    void readTtsReference(id).then((file) => {
      if (cancelled || revision !== referenceRevisions.current.get(id)) return;
      const owner = workspaceRef.current.threads.find((thread) => thread.id === id);
      if (!owner) return;
      setReferenceFiles((current) => Object.hasOwn(current, id) ? current : { ...current, [id]: file });
      if (file && owner.referenceFileName === undefined) {
        commit((current) => ({ ...current, threads: current.threads.map((thread) => thread.id === id
          ? { ...thread, referenceFileName: file.name } : thread) }));
      }
    });
    return () => { cancelled = true; };
  }, [activeThread.id, commit, referenceLoading]);

  const clearPendingJob = useCallback((pending: PendingAudioJob) => {
    if (pendingJob.current !== pending) return;
    pendingJob.current = null;
    try { localStorage.removeItem(PENDING_JOB_KEY); } catch { /* Thread data remains available in memory. */ }
  }, []);

  const reconcileJob = useCallback(async (next: TtsStatus, pending: PendingAudioJob | null, service: AudioConnection) => {
    if (!pending || pendingJob.current !== pending || admittingJob.current === pending.id) return null;
    const matching = next.id === pending.id;
    if (matching && (next.status === "setting_up" || next.status === "running" || next.status === "stopping")) return null;

    let take = matching && next.status === "complete" ? next.output : null;
    if (!matching || next.status === "failed" || (next.status === "complete" && (!take || (Array.isArray(next.outputs) && !next.outputs.includes(take.name))))) {
      const result = await request<{ output: TtsStatus["output"] }>(`/api/tts/result?jobId=${encodeURIComponent(pending.id)}`);
      if (result.output === undefined) throw new Error("The audio service could not verify the saved take. Try again.");
      take = result.output;
    }
    if (pendingJob.current !== pending || !isCurrentConnection(service)) return null;
    const thread = workspaceRef.current.threads.find((item) => item.id === pending.threadId);
    if (!thread) {
      clearPendingJob(pending);
      return null;
    }
    if (take) {
      const output: AudioOutput = {
        ...take, prompt: pending.text, createdAt: take.createdAt ?? Date.now(), model: pending.model,
        language: pending.language, speaker: pending.speaker, instruction: pending.instruction,
        designInstruction: pending.designInstruction, referenceText: pending.referenceText,
        referenceFileName: pending.referenceFileName, device: pending.device,
      };
      const alreadySaved = thread.outputs.some((item) => item.name === output.name);
      if (!alreadySaved) commit((current) => ({ ...current, threads: current.threads.map((thread) => thread.id === pending.threadId ? {
        ...thread,
        title: !thread.renamed && thread.title === "New audio thread" ? pending.text.trim().slice(0, 60) : thread.title,
        outputs: [output, ...thread.outputs],
        updatedAt: Date.now(),
      } : thread) }));
      if ((!matching || next.status === "failed") && !alreadySaved) {
        setError(null);
        setRecoveredTake({ jobId: pending.id, threadId: pending.threadId, name: output.name });
      }
      // A quit between this save and clearing the receipt can only cause another
      // idempotent reconciliation. Clearing first can lose the take.
      if (!flushWorkspace()) return take;
    } else if (!matching) {
      setError(INTERRUPTED_TAKE);
    }
    clearPendingJob(pending);
    return take;
  }, [clearPendingJob, commit, flushWorkspace, isCurrentConnection]);

  useEffect(() => {
    const flush = () => { flushWorkspace(); };
    window.addEventListener("pagehide", flush);
    const onVisibilityChange = () => { if (document.visibilityState === "hidden") flush(); };
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      flush();
      window.removeEventListener("pagehide", flush);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [flushWorkspace]);

  const refresh = useCallback(async () => {
    const service = connection.current;
    if (!service.ready || !service.url) return false;
    try {
      const pending = pendingJob.current;
      const next = validateStatus(await request<TtsStatus>("/api/tts/status"));
      if (!isCurrentConnection(service)) return false;
      const take = await reconcileJob(next, pending, service);
      if (!isCurrentConnection(service)) return false;
      if (Array.isArray(next.outputs)) {
        const existing = new Set(next.outputs);
        // A request-specific lookup can find a WAV published after this folder listing.
        if (take) existing.add(take.name);
        setAvailableOutputs(existing);
      }
      setStatus(take && next.id === pending?.id && next.status === "failed"
        ? { ...next, status: "complete", error: null, output: take } : next);
      hasLoadedStatus.current = true;
      setStatusConnection(service);
      setStatusFailure(null);
      return true;
    } catch (caught) {
      if (isCurrentConnection(service))
        setStatusFailure({ service, message: caught instanceof Error ? caught.message : "Could not reach the audio service.",
          code: caught instanceof TtsRequestError ? caught.code : undefined });
      return false;
    }
  }, [isCurrentConnection, reconcileJob]);

  useEffect(() => {
    if (!apiReady) return;
    if (!active && !pendingJob.current && !hasLoadedStatus.current) return;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = Date.now() + 90_000;
    const connect = async () => {
      const connected = await refresh();
      if (!disposed && !connected && Date.now() < deadline)
        timer = setTimeout(() => void connect(), 1000);
    };
    void connect();
    return () => { disposed = true; if (timer) clearTimeout(timer); };
  }, [active, apiReady, apiUrl, refresh]);

  const jobRunning = statusLoaded && (status.status === "running" || status.status === "setting_up" || status.status === "stopping");
  const checkingDevice = statusLoaded && status.deviceAvailability?.state === "checking";
  const deviceIssue = statusLoaded ? status.deviceAvailability?.reasons[computeDevice] ?? null : null;
  useEffect(() => {
    if (!active || !checkingDevice || jobRunning || busy) return;
    let closed = false;
    let timer: number;
    const check = async () => {
      await refresh();
      if (!closed) timer = window.setTimeout(check, 650);
    };
    timer = window.setTimeout(check, 650);
    return () => { closed = true; window.clearTimeout(timer); };
  }, [active, busy, checkingDevice, jobRunning, refresh]);

  useEffect(() => {
    if (!jobRunning || busy) return; // waitForJob already polls jobs started in this window.
    const timer = window.setInterval(() => {
      if (document.hidden) return;
      void refresh();
    }, 1500);
    return () => window.clearInterval(timer);
  }, [busy, jobRunning, refresh]);

  const updateThread = useCallback((id: string, patch: Partial<AudioThread>) => {
    commit((current) => ({ ...current, threads: current.threads.map((thread) => thread.id === id ? { ...thread, ...patch, updatedAt: Date.now() } : thread) }));
  }, [commit]);

  const updateOutput = useCallback((threadId: string, name: string, patch: Partial<AudioOutput>) => {
    commit((current) => ({ ...current, threads: current.threads.map((thread) => thread.id === threadId
      ? { ...thread, outputs: thread.outputs.map((output) => output.name === name ? { ...output, ...patch } : output), updatedAt: Date.now() }
      : thread) }));
  }, [commit]);

  const deleteOutput = useCallback(async (threadId: string, name: string, recordOnly = false) => {
    if (!workspaceRef.current.threads.some((thread) => thread.id === threadId && thread.outputs.some((output) => output.name === name)))
      throw new Error("This take is no longer in the thread.");
    if (!recordOnly) await window.studio.deleteOutputAudio(name);
    commit((current) => ({ ...current, threads: current.threads.map((thread) => thread.id === threadId
      ? { ...thread, outputs: thread.outputs.filter((output) => output.name !== name), updatedAt: Date.now() }
      : thread) }));
  }, [commit]);

  const newThread = useCallback(() => {
    const untouched = workspaceRef.current.threads.find((thread) => !thread.archived && !thread.renamed &&
      thread.title === "New audio thread" && !thread.text && !thread.outputs.length && !thread.instruction &&
      !thread.designInstruction && !thread.referenceText && !thread.referenceFileName &&
      referenceFiles[thread.id] === null && pendingJob.current?.threadId !== thread.id);
    if (untouched) {
      commit((current) => current.activeId === untouched.id ? current : { ...current, activeId: untouched.id });
      setError(null);
      return;
    }
    const thread = createAudioThread();
    setReferenceFiles((current) => ({ ...current, [thread.id]: null }));
    commit((current) => ({ activeId: thread.id, threads: [thread, ...current.threads] }));
  }, [commit, referenceFiles]);

  const selectThread = useCallback((id: string) => commit((current) => current.threads.some((thread) => thread.id === id) ? { ...current, activeId: id } : current), [commit]);
  const renameThread = useCallback((id: string, title: string) => {
    const clean = title.trim().slice(0, 80);
    if (clean) updateThread(id, { title: clean, renamed: true });
  }, [updateThread]);
  const archiveThread = useCallback((id: string) => commit((current) => {
    const thread = current.threads.find((item) => item.id === id);
    if (!thread) return current;
    const archived = !thread.archived;
    const nextThreads = current.threads.map((item) => item.id === id ? { ...item, archived, updatedAt: Date.now() } : item);
    const nextActive = current.activeId === id && archived ? nextThreads.find((item) => !item.archived)?.id ?? id : current.activeId;
    return { activeId: nextActive, threads: nextThreads };
  }), [commit]);
  const deleteThread = useCallback(async (id: string) => {
    const thread = workspaceRef.current.threads.find((item) => item.id === id);
    if (!thread) return;
    if (jobRunning && status.threadId === id) throw new Error("Stop the audio job before deleting this thread.");
    if (pendingJob.current?.threadId === id) throw new Error("Wait for the audio take to finish saving before deleting this thread.");
    if (editingReferences.current.has(id)) throw new Error("Wait for the reference clip to finish saving before deleting this thread.");
    if (typeof window.studio === "undefined") throw new Error("Audio deletion is available in the desktop app.");
    for (const output of thread.outputs) {
      await window.studio.deleteOutputAudio(output.name);
      commit((current) => ({ ...current, threads: current.threads.map((item) => item.id === id
        ? { ...item, outputs: item.outputs.filter((take) => take.name !== output.name), updatedAt: Date.now() }
        : item) }));
    }
    await writeTtsReference(id, null);
    referenceRevisions.current.delete(id);
    setReferenceFiles((current) => { const next = { ...current }; delete next[id]; return next; });
    commit((current) => {
      let threads = current.threads.filter((thread) => thread.id !== id);
      if (!threads.length) threads = [createAudioThread()];
      return { activeId: current.activeId === id ? threads[0].id : current.activeId, threads };
    });
  }, [commit, jobRunning, status.threadId]);

  const resetWorkspace = useCallback(() => {
    if (saveTimer.current) clearTimeout(saveTimer.current);
    saveTimer.current = null;
    workspaceDirty.current = false;
    pendingJob.current = null;
    setAvailableOutputs(null);
    setRecoveredTake(null);
    setTakeToReveal(null);
    try { localStorage.removeItem(PENDING_JOB_KEY); } catch { /* The active workspace is still reset. */ }
    void clearTtsReferences().catch(() => setError("Could not clear the saved voice clips."));
    referenceRevisions.current.clear();
    setReferenceIssue(null);
    setError(null);
    const thread = createAudioThread();
    setReferenceFiles({ [thread.id]: null });
    const next = { activeId: thread.id, threads: [thread] };
    workspaceRef.current = next;
    setWorkspace(next);
    saveAudioThreads(next);
  }, []);

  const setReferenceFile = useCallback(async (id: string, file: File | null, missingName: string | null = null) => {
    if (editingReferences.current.has(id)) return;
    editingReferences.current.add(id);
    setReferenceEdits(new Set(editingReferences.current));
    setReferenceIssue(null);
    try {
      if (file) await validateTtsReference(file);
      if (!workspaceRef.current.threads.some((thread) => thread.id === id)) return;
      await writeTtsReference(id, file);
      if (!workspaceRef.current.threads.some((thread) => thread.id === id)) return;
      referenceRevisions.current.set(id, (referenceRevisions.current.get(id) ?? 0) + 1);
      setReferenceFiles((current) => ({ ...current, [id]: file }));
      updateThread(id, { referenceFileName: file?.name ?? missingName });
      flushWorkspace();
    } catch (error) {
      if (workspaceRef.current.threads.some((thread) => thread.id === id)) {
        setReferenceIssue({ threadId: id, message: error instanceof Error ? error.message : "Could not save the reference clip." });
      }
    } finally {
      editingReferences.current.delete(id);
      setReferenceEdits(new Set(editingReferences.current));
    }
  }, [flushWorkspace, updateThread]);

  const waitForJob = useCallback(async (jobId: string, operation: "setup" | "generate") => {
    const service = connection.current;
    let failures = 0;
    while (isCurrentConnection(service)) {
      let next: TtsStatus;
      try {
        next = validateStatus(await request<TtsStatus>("/api/tts/status"));
      } catch (caught) {
        if (!isCurrentConnection(service)) return null;
        setStatusFailure({ service, message: "Reconnecting to the audio service…" });
        if (++failures >= 3) throw caught;
        await new Promise((resolve) => window.setTimeout(resolve, 1200));
        continue;
      }
      if (!isCurrentConnection(service)) return null;
      failures = 0;
      setStatusConnection(service);
      setStatusFailure(null);
      setStatus(next);
      const pending = pendingJob.current?.id === jobId ? pendingJob.current : null;
      const recovered = await reconcileJob(next, pending, service);
      if (!isCurrentConnection(service)) return null;
      if (recovered) {
        setAvailableOutputs((current) => current && !current.has(recovered.name) ? new Set([...current, recovered.name]) : current);
        return next;
      }
      if (next.id !== jobId) {
        if (operation === "generate" && !pending) return next;
        throw new Error(operation === "setup" ? "Audio setup was interrupted. Try setup again." : INTERRUPTED_TAKE);
      }
      if (next.status === "complete") return next;
      if (next.status === "stopped") return next;
      if (next.status === "failed") throw new Error(next.error || "Qwen3-TTS failed.");
      await new Promise((resolve) => window.setTimeout(resolve, 1200));
    }
    return null;
  }, [isCurrentConnection, reconcileJob]);

  const setupModel = useCallback(async (model: QwenTtsModel) => {
    if (!statusLoaded || requestActive.current || status.setupUnavailableReason || deviceIssue) return;
    const service = connection.current;
    requestActive.current = true;
    setBusy(true); setError(null);
    try {
      const threadId = activeThread.id;
      const started = await request<{ job: TtsStatus }>("/api/tts/setup", { model, threadId });
      if (!isCurrentConnection(service)) throw new Error("Audio setup was interrupted. Try setup again.");
      setStatus(started.job);
      if (!await waitForJob(started.job.id!, "setup")) throw new Error("Audio setup was interrupted. Try setup again.");
      await refresh();
    } catch (caught) { setError(caught instanceof Error ? caught.message : String(caught)); }
    finally { requestActive.current = false; setBusy(false); }
  }, [activeThread.id, deviceIssue, isCurrentConnection, refresh, status.setupUnavailableReason, statusLoaded, waitForJob]);

  const generate = useCallback(async () => {
    if (!statusLoaded || requestActive.current || deviceIssue) return;
    const service = connection.current;
    const thread = activeThread;
    if (!thread.text.trim()) { setError("Enter the text you want Qwen3-TTS to speak."); return; }
    if (thread.model === "voice-design-1.7b" && !thread.designInstruction.trim()) { setError("Describe the voice you want Qwen3-TTS to create."); return; }
    const file = thread.model.startsWith("base-") ? referenceFile : undefined;
    if (thread.model.startsWith("base-") && (referenceLoading || editingReferences.current.has(thread.id))) return;
    if (thread.model.startsWith("base-") && !file) { setError("Choose a reference voice clip for voice cloning."); return; }
    if (file && file.size > 12_000_000) { setError("Reference audio must be smaller than 12 MB."); return; }
    requestActive.current = true;
    setBusy(true); setError(null);
    let admitted = false;
    let pending: PendingAudioJob | undefined;
    try {
      if (pendingJob.current) {
        await refresh();
        if (pendingJob.current) return;
      }
      // Keep the target thread and its last edit available before submitting.
      flushWorkspace();
      let referenceAudio: string | undefined;
      if (file) referenceAudio = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onerror = () => reject(new Error("Could not read the reference audio."));
        reader.onload = () => resolve(String(reader.result).split(",", 2)[1] ?? "");
        reader.readAsDataURL(file);
      });
      if (!isCurrentConnection(service)) return;
      const threadId = thread.id;
      const requestedDevice = computeDevice === "CPU" ? "CPU" : "AUTO";
      pending = {
        id: crypto.randomUUID(), threadId, text: thread.text, model: thread.model, language: thread.language,
        speaker: thread.speaker, instruction: thread.instruction, designInstruction: thread.designInstruction,
        referenceText: thread.referenceText, referenceFileName: file?.name, device: requestedDevice,
      };
      pendingJob.current = pending;
      admittingJob.current = pending.id;
      try { localStorage.setItem(PENDING_JOB_KEY, JSON.stringify(pending)); } catch { /* The live job still completes in this window. */ }
      const started = await request<{ job: TtsStatus }>("/api/tts/generate", {
        requestId: pending.id, model: thread.model, threadId, text: thread.text, language: thread.language, speaker: thread.speaker,
        instruction: thread.model === "voice-design-1.7b" ? thread.designInstruction : thread.instruction,
        referenceText: thread.referenceText, referenceAudio, device: requestedDevice,
      });
      admitted = true;
      admittingJob.current = null;
      if (!isCurrentConnection(service)) return;
      setStatus(started.job);
      await waitForJob(pending.id, "generate");
    } catch (caught) {
      if (isCurrentConnection(service) && (!pending || admitted || (caught instanceof TtsRequestError && (caught.status === 400 || caught.code === "speech-request-storage")))) {
        if (pending && !admitted) clearPendingJob(pending);
        setError(caught instanceof Error ? caught.message : String(caught));
      }
    } finally {
      admittingJob.current = null;
      await refresh();
      requestActive.current = false;
      setBusy(false);
    }
  }, [activeThread, clearPendingJob, computeDevice, deviceIssue, flushWorkspace, isCurrentConnection, referenceFile, referenceLoading, refresh, statusLoaded, waitForJob]);

  const stopJob = useCallback(async () => {
    const jobId = status.id;
    if (!jobId || !jobRunning || status.status === "stopping" || stopRequest.current === jobId) return;
    const service = connection.current;
    stopRequest.current = jobId;
    setStoppingJobId(jobId);
    try {
      const { job } = await request<{ job: TtsStatus }>("/api/tts/stop", { jobId });
      if (!isCurrentConnection(service)) return;
      setStatus((current) => current.id === jobId && job.id === jobId &&
        (current.status === "running" || current.status === "setting_up" || current.status === "stopping") ? job : current);
    } catch (caught) {
      if (isCurrentConnection(service))
        setError(caught instanceof Error ? caught.message : "Could not stop the audio job.");
    } finally {
      if (stopRequest.current === jobId) {
        stopRequest.current = null;
        setStoppingJobId(null);
      }
    }
  }, [isCurrentConnection, jobRunning, status.id, status.status]);

  const stopping = jobRunning && (status.status === "stopping" || (stoppingJobId !== null && stoppingJobId === status.id));
  return { workspace, threads: workspace.threads, activeThread, status, statusLoaded, statusError, savePending, availableOutputs, computeDevice, retryStatus: refresh, busy, jobRunning, error, clearError: () => setError(null), referenceFile, missingReferenceName, referenceLoading, referenceSaving, referenceError: referenceIssue?.threadId === activeThread.id ? referenceIssue.message : null, checkingDevice, deviceIssue, setReferenceFile, updateThread, updateOutput, deleteOutput, newThread, selectThread, renameThread, archiveThread, deleteThread, resetWorkspace, setupModel, generate, stopJob, stopping, recoveredTake, revealTake, takeToReveal, acknowledgeTakeReveal };
}
