import { Modality, type GenerateContentResponse } from '@google/genai';
import { MAX_THINK_USER_MESSAGE_LENGTH } from '../validators/thinkValidator.ts';
import {
  classifyGeminiError,
  GeminiApiError,
  getGeminiClient,
  getGeminiV1BetaClient,
} from './gemini.ts';

export const DEFAULT_THINK_TRANSCRIBE_MODEL = 'gemini-3.5-transcribe';
export const DEFAULT_THINK_TTS_MODEL = 'gemini-3.8-flash-lite-tts';
export const DEFAULT_THINK_VOICE_NAME = 'Kore' as const;
export const MAX_THINK_SPEECH_TEXT_LENGTH = 1200;

export type ThinkPrebuiltVoiceName = 'Puck' | 'Charon' | 'Kore' | 'Fenrir' | 'Zephyr';

export function getConfiguredThinkTranscribeModel(): string {
  const configured = process.env.GEMINI_THINK_TRANSCRIBE_MODEL?.trim();
  return configured && configured.length > 0 ? configured : DEFAULT_THINK_TRANSCRIBE_MODEL;
}

export function getConfiguredThinkTtsModel(): string {
  const configured = process.env.GEMINI_THINK_TTS_MODEL?.trim();
  return configured && configured.length > 0 ? configured : DEFAULT_THINK_TTS_MODEL;
}

/**
 * Formats persisted THINK assistant Markdown replies into clean, bounded plain text
 * suitable for natural text-to-speech synthesis without inventing new content.
 */
export function formatReplyForSpeech(
  rawMarkdown: string,
  maxLength = MAX_THINK_SPEECH_TEXT_LENGTH
): { text: string; truncated: boolean } {
  if (!rawMarkdown || typeof rawMarkdown !== 'string') {
    return { text: '', truncated: false };
  }

  let text = rawMarkdown
    // Replace fenced code blocks with a brief spoken cue
    .replace(/```[\s\S]*?```/g, ' (code snippet omitted) ')
    // Convert markdown links [label](url) to label
    .replace(/\[([^\]]+)\]\((?:[^)]+)\)/g, '$1')
    // Strip standalone URLs so TTS does not read raw URLs aloud
    .replace(/https?:\/\/\S+/gi, '')
    // Unwrap inline code backticks while preserving entity/command names
    .replace(/`([^`]+)`/g, '$1')
    // Strip markdown heading prefixes
    .replace(/^\s{0,3}#{1,6}\s+/gm, '')
    // Strip blockquote prefixes
    .replace(/^\s*>\s?/gm, '')
    // Normalize bullet/numbered list items into natural spoken sentences
    .replace(/^\s*(?:[-*+]|\d+\.)\s+/gm, '')
    // Strip bold/italic/strikethrough emphasis markers
    .replace(/(\*\*|__)(.*?)\1/g, '$2')
    .replace(/(\*|_)(.*?)\1/g, '$2')
    .replace(/~~(.*?)~~/g, '$1');

  // Turn line breaks without terminal punctuation into brief sentence pauses
  text = text
    .split(/\r?\n+/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((line) => (/[.!?:;]$/.test(line) ? line : `${line}.`))
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (!text) {
    return { text: '', truncated: false };
  }

  if (text.length <= maxLength) {
    return { text, truncated: false };
  }

  const suffix = ' See the full response on your screen.';
  const budget = Math.max(40, maxLength - suffix.length);
  let slice = text.slice(0, budget);

  // Prefer ending on a sentence boundary, otherwise on a word boundary
  const lastSentenceBreak = Math.max(
    slice.lastIndexOf('. '),
    slice.lastIndexOf('! '),
    slice.lastIndexOf('? ')
  );
  if (lastSentenceBreak >= Math.floor(budget * 0.5)) {
    slice = slice.slice(0, lastSentenceBreak + 1);
  } else {
    const lastSpace = slice.lastIndexOf(' ');
    if (lastSpace >= Math.floor(budget * 0.5)) {
      slice = slice.slice(0, lastSpace);
    }
    slice = slice.replace(/[,;:\-]+$/, '').trimEnd();
    if (!/[.!?]$/.test(slice)) {
      slice = `${slice}.`;
    }
  }

  return {
    text: `${slice}${suffix}`,
    truncated: true,
  };
}

function wrapRawPcmAsWav(pcmBuffer: Buffer, sampleRate = 24000): Buffer {
  const numChannels = 1;
  const bitsPerSample = 16;
  const byteRate = (sampleRate * numChannels * bitsPerSample) / 8;
  const blockAlign = (numChannels * bitsPerSample) / 8;
  const header = Buffer.alloc(44);

  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + pcmBuffer.length, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16); // PCM subchunk size
  header.writeUInt16LE(1, 20); // PCM format
  header.writeUInt16LE(numChannels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(bitsPerSample, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(pcmBuffer.length, 40);

  return Buffer.concat([header, pcmBuffer]);
}

function parsePcmSampleRate(mimeType: string | undefined): number {
  if (!mimeType) return 24000;
  const match = /rate=(\d{4,6})/i.exec(mimeType);
  if (!match) return 24000;
  const parsed = Number(match[1]);
  return Number.isInteger(parsed) && parsed >= 8000 && parsed <= 96000 ? parsed : 24000;
}

export interface TranscribeThinkAudioOverrideParams {
  model: string;
  mimeType: string;
  audioBase64: string;
  abortSignal?: AbortSignal;
}

export type ThinkTranscribeOverride = (
  params: TranscribeThinkAudioOverrideParams
) => Promise<{ text?: string | undefined }>;

export interface TranscribedThinkAudioResult {
  transcript: string;
  truncated: boolean;
  model: string;
}

export async function transcribeThinkAudio(params: {
  audioBase64: string;
  mimeType: string;
  abortSignal?: AbortSignal;
  transcribeFn?: ThinkTranscribeOverride;
}): Promise<TranscribedThinkAudioResult> {
  try {
    const model = getConfiguredThinkTranscribeModel();
    const response = params.transcribeFn
      ? await params.transcribeFn({
          model,
          mimeType: params.mimeType,
          audioBase64: params.audioBase64,
          abortSignal: params.abortSignal,
        })
      : await (async () => {
          const requestPayload = {
            model,
            contents: {
              parts: [
                {
                  inlineData: {
                    mimeType: params.mimeType,
                    data: params.audioBase64,
                  },
                },
                {
                  text: 'Transcribe the spoken audio accurately into plain text. Return only the spoken words without timestamps, speaker labels, or commentary. If there is no intelligible speech, return an empty string.',
                },
              ],
            },
            config: params.abortSignal ? { abortSignal: params.abortSignal } : undefined,
          };

          try {
            return await getGeminiClient().models.generateContent(requestPayload);
          } catch (primaryError) {
            const primaryClassified = classifyGeminiError(primaryError);
            if (
              primaryClassified.code === 'GEMINI_MODEL_UNAVAILABLE' &&
              !params.abortSignal?.aborted
            ) {
              return await getGeminiV1BetaClient().models.generateContent(requestPayload);
            }
            throw primaryError;
          }
        })();

    const raw = (response.text ?? '').replace(/\s+/g, ' ').trim();
    if (!raw) {
      return {
        transcript: '',
        truncated: false,
        model,
      };
    }

    if (raw.length <= MAX_THINK_USER_MESSAGE_LENGTH) {
      return {
        transcript: raw,
        truncated: false,
        model,
      };
    }

    return {
      transcript: raw.slice(0, MAX_THINK_USER_MESSAGE_LENGTH).trimEnd(),
      truncated: true,
      model,
    };
  } catch (error) {
    const classified = classifyGeminiError(error);
    if (!params.abortSignal?.aborted) {
      const detail = error instanceof Error ? error.message : String(error ?? 'Unknown error');
      console.error(
        `[THINK Voice] Transcription failed (${classified.code}, status=${classified.status}): ${detail.slice(0, 300)}`
      );
    }
    throw classified;
  }
}

export interface SynthesizeThinkSpeechOverrideParams {
  model: string;
  text: string;
  voiceName: ThinkPrebuiltVoiceName;
  abortSignal?: AbortSignal;
}

export type ThinkSynthesizeOverride = (
  params: SynthesizeThinkSpeechOverrideParams
) => Promise<Pick<GenerateContentResponse, 'candidates'> | { inlineData?: { data?: string; mimeType?: string } }>;

export interface SynthesizedThinkSpeechResult {
  audioBuffer: Buffer;
  mimeType: 'audio/wav';
  model: string;
  voiceName: ThinkPrebuiltVoiceName;
}

export async function synthesizeThinkSpeech(params: {
  text: string;
  voiceName?: ThinkPrebuiltVoiceName;
  abortSignal?: AbortSignal;
  synthesizeFn?: ThinkSynthesizeOverride;
}): Promise<SynthesizedThinkSpeechResult> {
  const voiceName = params.voiceName ?? DEFAULT_THINK_VOICE_NAME;
  const speechText = params.text.trim();
  if (!speechText) {
    throw new GeminiApiError(
      'No speakable text was provided for speech synthesis.',
      422,
      'THINK_EMPTY_SPEECH_TEXT'
    );
  }

  try {
    const model = getConfiguredThinkTtsModel();
    const response = params.synthesizeFn
      ? await params.synthesizeFn({
          model,
          text: speechText,
          voiceName,
          abortSignal: params.abortSignal,
        })
      : await (async () => {
          const requestPayload = {
            model,
            contents: [
              {
                role: 'user',
                parts: [
                  {
                    text: speechText,
                    speechMetadata: {
                      style: 'Warm, calm, clear personal planning assistant',
                    },
                  },
                ],
              },
            ],
            config: {
              responseModalities: [Modality.AUDIO],
              speechConfig: {
                voiceConfig: {
                  prebuiltVoiceConfig: { voiceName },
                },
              },
              ...(params.abortSignal ? { abortSignal: params.abortSignal } : {}),
            },
          };

          return await getGeminiV1BetaClient().models.generateContent(requestPayload);
        })();

    let inlineData: { data?: string; mimeType?: string } | undefined;
    if ('inlineData' in response && response.inlineData) {
      inlineData = response.inlineData;
    } else if ('candidates' in response) {
      const parts = response.candidates?.[0]?.content?.parts ?? [];
      for (const part of parts) {
        if (part.inlineData?.data) {
          inlineData = part.inlineData;
          break;
        }
      }
    }

    if (!inlineData?.data) {
      throw new GeminiApiError(
        'THINK speech synthesis returned no audio output. Please try again.',
        502,
        'GEMINI_EMPTY_AUDIO'
      );
    }

    const rawBytes = Buffer.from(inlineData.data, 'base64');
    if (rawBytes.length === 0) {
      throw new GeminiApiError(
        'THINK speech synthesis returned an empty audio buffer.',
        502,
        'GEMINI_EMPTY_AUDIO'
      );
    }

    const hasRiffHeader =
      rawBytes.length >= 44 && rawBytes.subarray(0, 4).toString('ascii') === 'RIFF';
    const lowerMime = (inlineData.mimeType ?? '').toLowerCase();
    const audioBuffer =
      hasRiffHeader || (!lowerMime.includes('l16') && !lowerMime.includes('pcm'))
        ? rawBytes
        : wrapRawPcmAsWav(rawBytes, parsePcmSampleRate(inlineData.mimeType));

    return {
      audioBuffer,
      mimeType: 'audio/wav',
      model,
      voiceName,
    };
  } catch (error) {
    const classified = classifyGeminiError(error);
    if (!params.abortSignal?.aborted) {
      const detail = error instanceof Error ? error.message : String(error ?? 'Unknown error');
      console.error(
        `[THINK Voice] Speech synthesis failed (${classified.code}, status=${classified.status}): ${detail.slice(0, 300)}`
      );
    }
    throw classified;
  }
}
