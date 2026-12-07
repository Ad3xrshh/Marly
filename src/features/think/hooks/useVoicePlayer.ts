import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { fetchThinkSpeechAudio } from '../../../services/thinkApi';
import type { ThinkPrebuiltVoiceName } from '../../../types/think';
import {
  type AudioElementLike,
  createVoicePlayerController,
  isVoicePlaybackSupported,
  type VoicePlayerController,
  type VoicePlayerSnapshot,
} from '../utils/voicePlayback';

export interface UseVoicePlayerOptions {
  getAccessToken: () => Promise<string | null>;
  voiceName?: ThinkPrebuiltVoiceName;
  maxCacheEntries?: number;
  fetchSpeechAudioFn?: typeof fetchThinkSpeechAudio;
  createAudioElement?: () => AudioElementLike;
}

export interface UseVoicePlayerReturn extends VoicePlayerSnapshot {
  isSupported: boolean;
  playMessage: (messageId: number) => Promise<boolean>;
  stop: () => void;
  clearError: () => void;
  clearCache: () => void;
}

export function useVoicePlayer(options: UseVoicePlayerOptions): UseVoicePlayerReturn {
  const [isSupported] = useState<boolean>(
    () => Boolean(options.createAudioElement) || isVoicePlaybackSupported()
  );

  const getAccessTokenRef = useRef(options.getAccessToken);
  getAccessTokenRef.current = options.getAccessToken;
  const fetchSpeechAudioRef = useRef(options.fetchSpeechAudioFn ?? fetchThinkSpeechAudio);
  fetchSpeechAudioRef.current = options.fetchSpeechAudioFn ?? fetchThinkSpeechAudio;
  const voiceNameRef = useRef(options.voiceName);
  voiceNameRef.current = options.voiceName;

  const createController = useCallback(() => {
    return createVoicePlayerController({
      getAccessToken: () => getAccessTokenRef.current(),
      fetchSpeechAudio: (token, messageId, reqOptions) =>
        fetchSpeechAudioRef.current(token, messageId, {
          ...reqOptions,
          voiceName: reqOptions?.voiceName ?? voiceNameRef.current,
        }),
      createAudioElement: options.createAudioElement,
      maxCacheEntries: options.maxCacheEntries,
    });
  }, [options.createAudioElement, options.maxCacheEntries]);

  const controllerRef = useRef<VoicePlayerController | null>(null);
  if (!controllerRef.current) {
    controllerRef.current = createController();
  }

  const [snapshot, setSnapshot] = useState<VoicePlayerSnapshot>(
    () => controllerRef.current!.getSnapshot()
  );

  useEffect(() => {
    if (!controllerRef.current) {
      controllerRef.current = createController();
    }
    const controller = controllerRef.current;
    setSnapshot(controller.getSnapshot());
    const unsubscribe = controller.subscribe((next) => {
      setSnapshot(next);
    });
    return () => {
      unsubscribe();
      controller.dispose();
      controllerRef.current = null;
    };
  }, [createController]);

  const playMessage = useCallback(async (messageId: number) => {
    const controller = controllerRef.current;
    if (!controller) return false;
    return controller.playMessage(messageId);
  }, []);

  const stop = useCallback(() => {
    controllerRef.current?.stop();
  }, []);

  const clearError = useCallback(() => {
    controllerRef.current?.clearError();
  }, []);

  const clearCache = useCallback(() => {
    controllerRef.current?.clearCache();
  }, []);

  return useMemo(
    () => ({
      isSupported,
      status: snapshot.status,
      activeMessageId: snapshot.activeMessageId,
      error: snapshot.error,
      activeMessageTruncated: snapshot.activeMessageTruncated,
      playMessage,
      stop,
      clearError,
      clearCache,
    }),
    [
      clearCache,
      clearError,
      isSupported,
      playMessage,
      snapshot.activeMessageId,
      snapshot.activeMessageTruncated,
      snapshot.error,
      snapshot.status,
      stop,
    ]
  );
}
