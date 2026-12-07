import { useCallback, useEffect, useRef, useState } from 'react';
import {
  isVoiceRecordingSupported,
  mapVoiceRecorderError,
  normalizeVoiceMimeType,
  pickSupportedAudioMimeType,
  type RecordedVoiceClip,
  VOICE_MAX_AUDIO_BYTES,
  VOICE_MAX_DURATION_SECONDS,
  VOICE_MIN_AUDIO_BYTES,
  type VoiceRecorderErrorInfo,
} from '../utils/voiceRecording';

export type VoiceRecorderStatus = 'idle' | 'requesting_permission' | 'recording' | 'error';

export interface UseVoiceRecorderOptions {
  maxDurationSeconds?: number;
  maxAudioBytes?: number;
  disabled?: boolean;
  onRecorded?: (clip: RecordedVoiceClip) => void;
}

export interface UseVoiceRecorderReturn {
  isSupported: boolean;
  status: VoiceRecorderStatus;
  elapsedSeconds: number;
  maxDurationSeconds: number;
  audioLevel: number;
  error: VoiceRecorderErrorInfo | null;
  lastClip: RecordedVoiceClip | null;
  startRecording: () => Promise<void>;
  stopRecording: () => void;
  cancelRecording: () => void;
  clearLastClip: () => void;
  clearError: () => void;
}

export function useVoiceRecorder(options: UseVoiceRecorderOptions = {}): UseVoiceRecorderReturn {
  const maxDurationSeconds = options.maxDurationSeconds ?? VOICE_MAX_DURATION_SECONDS;
  const maxAudioBytes = options.maxAudioBytes ?? VOICE_MAX_AUDIO_BYTES;
  const disabled = options.disabled ?? false;

  const [isSupported] = useState<boolean>(() => isVoiceRecordingSupported());
  const [status, setStatus] = useState<VoiceRecorderStatus>('idle');
  const [elapsedSeconds, setElapsedSeconds] = useState(0);
  const [audioLevel, setAudioLevel] = useState(0);
  const [error, setError] = useState<VoiceRecorderErrorInfo | null>(null);
  const [lastClip, setLastClip] = useState<RecordedVoiceClip | null>(null);

  const onRecordedRef = useRef(options.onRecorded);
  onRecordedRef.current = options.onRecorded;

  const statusRef = useRef<VoiceRecorderStatus>('idle');
  const sessionIdRef = useRef(0);
  const mediaStreamRef = useRef<MediaStream | null>(null);
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const totalBytesRef = useRef(0);
  const selectedMimeRef = useRef<string | undefined>(undefined);
  const startedAtRef = useRef<number>(0);

  const timerIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const maxDurationTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const audioContextRef = useRef<AudioContext | null>(null);
  const analyserRafRef = useRef<number | null>(null);

  const updateStatus = useCallback((next: VoiceRecorderStatus) => {
    statusRef.current = next;
    setStatus(next);
  }, []);

  const stopAudioMeter = useCallback(() => {
    if (analyserRafRef.current !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(analyserRafRef.current);
      analyserRafRef.current = null;
    }
    if (audioContextRef.current) {
      const ctx = audioContextRef.current;
      audioContextRef.current = null;
      if (ctx.state !== 'closed') {
        void ctx.close().catch(() => {
          // Ignore close errors on already-closed AudioContext
        });
      }
    }
    setAudioLevel(0);
  }, []);

  const clearTimers = useCallback(() => {
    if (timerIntervalRef.current !== null) {
      clearInterval(timerIntervalRef.current);
      timerIntervalRef.current = null;
    }
    if (maxDurationTimeoutRef.current !== null) {
      clearTimeout(maxDurationTimeoutRef.current);
      maxDurationTimeoutRef.current = null;
    }
  }, []);

  const stopMediaStream = useCallback(() => {
    if (mediaStreamRef.current) {
      for (const track of mediaStreamRef.current.getTracks()) {
        try {
          track.stop();
        } catch {
          // Ignore track stop errors
        }
      }
      mediaStreamRef.current = null;
    }
  }, []);

  const cleanupResources = useCallback(
    (abortRecorder: boolean) => {
      clearTimers();
      stopAudioMeter();

      const recorder = mediaRecorderRef.current;
      if (recorder) {
        if (abortRecorder) {
          recorder.ondataavailable = null;
          recorder.onerror = null;
          recorder.onstop = null;
          if (recorder.state !== 'inactive') {
            try {
              recorder.stop();
            } catch {
              // Ignore recorder stop errors during forced cleanup
            }
          }
        }
        mediaRecorderRef.current = null;
      }

      stopMediaStream();
      chunksRef.current = [];
      totalBytesRef.current = 0;
    },
    [clearTimers, stopAudioMeter, stopMediaStream]
  );

  const failWithError = useCallback(
    (errInfo: VoiceRecorderErrorInfo) => {
      sessionIdRef.current += 1;
      cleanupResources(true);
      setElapsedSeconds(0);
      setError(errInfo);
      updateStatus('error');
    },
    [cleanupResources, updateStatus]
  );

  const startAudioLevelMeter = useCallback(
    (stream: MediaStream, activeSessionId: number) => {
      if (typeof window === 'undefined') return;
      const AudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!AudioCtx) return;

      try {
        const audioCtx = new AudioCtx();
        audioContextRef.current = audioCtx;
        const source = audioCtx.createMediaStreamSource(stream);
        const analyser = audioCtx.createAnalyser();
        analyser.fftSize = 256;
        analyser.smoothingTimeConstant = 0.7;
        source.connect(analyser);

        const buffer = new Uint8Array(analyser.fftSize);
        let lastFrameTime = 0;

        const sample = (timestamp: number) => {
          if (sessionIdRef.current !== activeSessionId || statusRef.current !== 'recording') {
            return;
          }
          if (timestamp - lastFrameTime >= 75) {
            lastFrameTime = timestamp;
            analyser.getByteTimeDomainData(buffer);
            let sumSquares = 0;
            for (let i = 0; i < buffer.length; i += 1) {
              const centered = (buffer[i] - 128) / 128;
              sumSquares += centered * centered;
            }
            const rms = Math.sqrt(sumSquares / buffer.length);
            const normalized = Math.min(1, Math.max(0, rms * 3.2));
            setAudioLevel(normalized);
          }
          analyserRafRef.current = requestAnimationFrame(sample);
        };

        analyserRafRef.current = requestAnimationFrame(sample);
      } catch {
        // Audio level metering is an enhancement; recording continues if AudioContext fails
      }
    },
    []
  );

  const stopRecording = useCallback(() => {
    const recorder = mediaRecorderRef.current;
    if (statusRef.current !== 'recording' || !recorder) return;

    clearTimers();
    stopAudioMeter();

    if (recorder.state !== 'inactive') {
      try {
        recorder.stop();
      } catch (err) {
        failWithError(mapVoiceRecorderError(err));
      }
    }
  }, [clearTimers, failWithError, stopAudioMeter]);

  const cancelRecording = useCallback(() => {
    sessionIdRef.current += 1;
    cleanupResources(true);
    setElapsedSeconds(0);
    setError(null);
    updateStatus('idle');
  }, [cleanupResources, updateStatus]);

  const startRecording = useCallback(async () => {
    if (disabled) return;
    if (statusRef.current === 'requesting_permission' || statusRef.current === 'recording') {
      return;
    }

    if (!isVoiceRecordingSupported()) {
      failWithError({
        code: 'UNSUPPORTED_BROWSER',
        message: 'Voice recording is not supported in this browser. You can still type your prompt.',
      });
      return;
    }

    const sessionId = sessionIdRef.current + 1;
    sessionIdRef.current = sessionId;

    setError(null);
    setLastClip(null);
    setElapsedSeconds(0);
    updateStatus('requesting_permission');

    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch (err) {
      if (sessionIdRef.current !== sessionId) return;
      failWithError(mapVoiceRecorderError(err));
      return;
    }

    // If cancelled or unmounted while waiting on browser permission dialog, release tracks immediately
    if (sessionIdRef.current !== sessionId) {
      for (const track of stream.getTracks()) {
        try {
          track.stop();
        } catch {
          // Ignore track stop error
        }
      }
      return;
    }

    mediaStreamRef.current = stream;
    chunksRef.current = [];
    totalBytesRef.current = 0;

    const preferredMime = pickSupportedAudioMimeType();
    selectedMimeRef.current = preferredMime;

    let recorder: MediaRecorder;
    try {
      recorder = preferredMime
        ? new MediaRecorder(stream, { mimeType: preferredMime })
        : new MediaRecorder(stream);
    } catch (err) {
      failWithError(mapVoiceRecorderError(err));
      return;
    }

    mediaRecorderRef.current = recorder;

    recorder.ondataavailable = (event: BlobEvent) => {
      if (sessionIdRef.current !== sessionId) return;
      if (!event.data || event.data.size === 0) return;

      chunksRef.current.push(event.data);
      totalBytesRef.current += event.data.size;

      if (totalBytesRef.current > maxAudioBytes) {
        failWithError({
          code: 'AUDIO_TOO_LARGE',
          message:
            'Voice recording reached the 4 MB upload limit. Please record a shorter message.',
        });
      }
    };

    recorder.onerror = (event: Event) => {
      if (sessionIdRef.current !== sessionId) return;
      const errObj =
        event && 'error' in event ? (event as Event & { error?: unknown }).error : event;
      failWithError(mapVoiceRecorderError(errObj));
    };

    recorder.onstop = () => {
      if (sessionIdRef.current !== sessionId) {
        cleanupResources(false);
        return;
      }

      const rawChunks = chunksRef.current;
      const firstChunkType = rawChunks[0]?.type;
      const resolvedRawMime = recorder.mimeType || firstChunkType || selectedMimeRef.current || '';
      const durationSeconds = Math.max(
        1,
        Math.min(maxDurationSeconds, Math.round((Date.now() - startedAtRef.current) / 1000))
      );

      const blob = new Blob(rawChunks, {
        type: resolvedRawMime || 'audio/webm',
      });

      cleanupResources(false);
      setElapsedSeconds(0);

      if (blob.size < VOICE_MIN_AUDIO_BYTES) {
        failWithError({
          code: 'EMPTY_AUDIO',
          message: 'No audio was captured. Hold the recording slightly longer and try again.',
        });
        return;
      }

      if (blob.size > maxAudioBytes) {
        failWithError({
          code: 'AUDIO_TOO_LARGE',
          message: 'Voice recording exceeds the 4 MB upload limit. Please record a shorter clip.',
        });
        return;
      }

      const normalizedMime = normalizeVoiceMimeType(resolvedRawMime || blob.type);
      if (!normalizedMime) {
        failWithError({
          code: 'UNSUPPORTED_MIME',
          message: 'Your browser produced an unsupported audio format for transcription.',
        });
        return;
      }

      const clip: RecordedVoiceClip = {
        blob,
        mimeType: normalizedMime,
        durationSeconds,
        byteLength: blob.size,
      };

      updateStatus('idle');
      setLastClip(clip);
      onRecordedRef.current?.(clip);
    };

    try {
      startedAtRef.current = Date.now();
      updateStatus('recording');
      startAudioLevelMeter(stream, sessionId);

      timerIntervalRef.current = setInterval(() => {
        if (sessionIdRef.current !== sessionId) return;
        const elapsed = Math.min(
          maxDurationSeconds,
          Math.floor((Date.now() - startedAtRef.current) / 1000)
        );
        setElapsedSeconds(elapsed);
      }, 200);

      maxDurationTimeoutRef.current = setTimeout(() => {
        if (sessionIdRef.current !== sessionId) return;
        stopRecording();
      }, maxDurationSeconds * 1000);

      recorder.start(1000);
    } catch (err) {
      failWithError(mapVoiceRecorderError(err));
    }
  }, [
    cleanupResources,
    disabled,
    failWithError,
    maxAudioBytes,
    maxDurationSeconds,
    startAudioLevelMeter,
    stopRecording,
    updateStatus,
  ]);

  const clearLastClip = useCallback(() => {
    setLastClip(null);
  }, []);

  const clearError = useCallback(() => {
    setError(null);
    if (statusRef.current === 'error') {
      updateStatus('idle');
    }
  }, [updateStatus]);

  useEffect(() => {
    return () => {
      sessionIdRef.current += 1;
      cleanupResources(true);
    };
  }, [cleanupResources]);

  return {
    isSupported,
    status,
    elapsedSeconds,
    maxDurationSeconds,
    audioLevel,
    error,
    lastClip,
    startRecording,
    stopRecording,
    cancelRecording,
    clearLastClip,
    clearError,
  };
}
