/**
 * stdlib-media-voice.ts — Drop-in WebRTC SFU adapter for Node/Beelink bridges
 * (A&A SIP phone bridge & WhatsApp calls bridge) targeting `@repos/stdlib/media`
 * (`MediaFacet` + `CallFacet` + `OpenAiLiveFacet` / `GeminiLiveFacet`).
 *
 * Replaces `@iterate-com/voice/call` so inbound/outbound phone calls join the
 * exact same Cloudflare Realtime SFU call as ESP32 devices and browsers.
 */
import { randomUUID } from "node:crypto";
import OpusScript from "opusscript";
import { MediaStreamTrack, RTCPeerConnection, RtpHeader, RtpPacket } from "werift";

export type SpeakerFrame = {
  pcm?: string;
  clearSpeakerBufferBeforeFrame?: boolean;
  lastFrameOfAnswer?: boolean;
};

export type VoiceFact =
  | {
      type: "events.iterate.com/voice-agent/conversation-accepted";
      payload: Record<string, unknown>;
    }
  | { type: "events.iterate.com/voice-agent/provider-error-reported"; payload: { message: string } }
  | { type: "events.iterate.com/voice-agent/utterance-transcribed"; payload: { text: string } }
  | { type: "events.iterate.com/voice-agent/answer-transcribed"; payload: { text: string } }
  | { type: "events.iterate.com/voice-agent/call-ended"; payload: { reason: string } };

export type VoiceCallStats = {
  micFramesSent: number;
  micFramesDropped: number;
  micFramesFailed: number;
  spkChunksReceived: number;
  spkMsReceived: number;
};

export type VoiceCallOptions = {
  onSpeakerFrame: (frame: SpeakerFrame) => void;
  onFact?: (fact: VoiceFact) => void;
  onEnded?: (reason: string) => void;
};

export type VoiceCall = {
  activation: string;
  pressed: Promise<void>;
  ended: Promise<void>;
  stats: VoiceCallStats;
  sendMicFrame(pcm16kBase64: string): void;
  speak(text: string): Promise<void>;
  hangUp(reason?: string): Promise<void>;
  end(reason?: string): Promise<void>;
};

export type MediaFacetHandle = {
  iceServers(): Promise<Array<{ urls: string | string[]; username?: string; credential?: string }>>;
  publish(
    source: string,
    input: {
      sdp: string;
      tracks: Array<{ track: string; kind: "audio" | "video"; mid: string }>;
      page?: string;
      label?: string;
    },
  ): Promise<{ sessionId: string; sdp: string }>;
  confirm(source: string, sessionId: string): Promise<unknown>;
  unpublish(source: string, why?: string): Promise<unknown>;
  snapshot(): Promise<{
    state?: {
      sources?: Record<
        string,
        {
          live?: boolean;
          context?: string;
          source?: string;
          tracks?: Record<string, { track: string; kind: string }>;
        }
      >;
    };
  }>;
  pull(input: {
    tracks: Array<{ context: string; source: string; track: string }>;
    subscriberSessionId?: string;
  }): Promise<{ subscriberSessionId: string; sdp: string }>;
  renegotiate(input: { subscriberSessionId: string; sdp: string }): Promise<unknown>;
};

export type StreamContextHandle = {
  append(
    event:
      | { type: string; payload: Record<string, unknown> }
      | Array<{ type: string; payload: Record<string, unknown> }>,
    ...more: Array<{ type: string; payload: Record<string, unknown> }>
  ): Promise<Array<{ offset: number; [key: string]: unknown }>>;
  facets: { get(name: string): Promise<MediaFacetHandle> };
  subscribe(
    options: { name: string; consumes?: string[] },
    onUpdate: (events: Array<{ type: string; payload?: Record<string, unknown> }>) => void,
  ): Promise<{ unsubscribe(): Promise<unknown> }>;
};

export type VoiceMind = {
  cd(path: string): StreamContextHandle;
};

export type VoiceDevice<C extends StreamContextHandle = StreamContextHandle> = {
  client: string;
  path: string;
  agentPath: string;
  context: C;
  moveTo(nextMind: VoiceMind): Promise<void>;
  call(options: VoiceCallOptions): VoiceCall;
  close(): void;
};

/** Upsample 16 kHz mono PCM16 (320 samples = 20 ms) to 48 kHz mono PCM16 (960 samples). */
function upsample16kTo48k(pcm16k: Int16Array): Int16Array {
  const out = new Int16Array(pcm16k.length * 3);
  for (let i = 0; i < pcm16k.length; i++) {
    const a = pcm16k[i]!;
    const b = i + 1 < pcm16k.length ? pcm16k[i + 1]! : a;
    out[i * 3] = a;
    out[i * 3 + 1] = Math.round((a * 2 + b) / 3);
    out[i * 3 + 2] = Math.round((a + b * 2) / 3);
  }
  return out;
}

/** Downsample 48 kHz mono PCM16 (960 samples = 20 ms) to 16 kHz mono PCM16 (320 samples). */
function downsample48kTo16k(pcm48k: Int16Array): Int16Array {
  const n = Math.floor(pcm48k.length / 3);
  const out = new Int16Array(n);
  for (let i = 0; i < n; i++) {
    out[i] = Math.round((pcm48k[i * 3]! + pcm48k[i * 3 + 1]! + pcm48k[i * 3 + 2]!) / 3);
  }
  return out;
}

function extractAudioMid(sdp: string): string {
  const lines = sdp.split(/\r?\n/);
  let inAudio = false;
  for (const line of lines) {
    if (line.startsWith("m=")) inAudio = line.startsWith("m=audio");
    else if (inAudio && line.startsWith("a=mid:")) return line.slice(6).trim();
  }
  return "0";
}

function udpOnlySdp(sdp: string): string {
  return sdp
    .split(/\r?\n/)
    .filter((line) => !(line.startsWith("a=candidate:") && /\btcp\b/i.test(line)))
    .join("\r\n");
}

function normalizeIceServers(
  raw: Array<{ urls: string | string[]; username?: string; credential?: string }>,
): Array<{ urls: string; username?: string; credential?: string }> {
  const out: Array<{ urls: string; username?: string; credential?: string }> = [];
  for (const entry of raw) {
    const urls = Array.isArray(entry.urls) ? entry.urls : [entry.urls];
    for (const url of urls) {
      if (url.includes("transport=tcp") || url.startsWith("turns:")) continue;
      out.push({
        urls: url,
        ...(entry.username ? { username: entry.username } : {}),
        ...(entry.credential ? { credential: entry.credential } : {}),
      });
    }
  }
  return out;
}

export async function connectVoiceDevice<M extends VoiceMind>(
  initialMind: M,
  options: {
    client: string;
    contextPath?: string;
    voiceFacet?: string;
  },
): Promise<VoiceDevice<ReturnType<M["cd"]>>> {
  let mind: VoiceMind = initialMind;
  const callContextPath = options.contextPath ?? "/agents/main";
  const voiceFacet = options.voiceFacet ?? "voice-openai";

  const device: VoiceDevice<ReturnType<M["cd"]>> = {
    client: options.client,
    path: callContextPath,
    agentPath: callContextPath,
    get context() {
      return mind.cd(callContextPath) as ReturnType<M["cd"]>;
    },
    async moveTo(nextMind: VoiceMind) {
      mind = nextMind;
    },
    call(callOptions: VoiceCallOptions): VoiceCall {
      const activation = `${options.client}-${randomUUID().slice(0, 8)}`;
      const page = activation;
      const source = `bridge-${page}`;
      const stats: VoiceCallStats = {
        micFramesSent: 0,
        micFramesDropped: 0,
        micFramesFailed: 0,
        spkChunksReceived: 0,
        spkMsReceived: 0,
      };

      const pressed = Promise.withResolvers<void>();
      const ended = Promise.withResolvers<void>();
      let closed = false;
      let pubPc: RTCPeerConnection | null = null;
      let subPc: RTCPeerConnection | null = null;
      let subSessionId: string | undefined;
      let mediaFacet: MediaFacetHandle | null = null;
      let subscription: { unsubscribe(): Promise<unknown> } | null = null;
      let published = false;
      let subscribedKey = "";

      const opusEnc = new OpusScript(48000, 1, OpusScript.Application.VOIP);
      const opusDec = new OpusScript(48000, 1, OpusScript.Application.VOIP);
      const txTrack = new MediaStreamTrack({ kind: "audio" });
      let txSeq = Math.floor(Math.random() * 0xffff);
      let txTimestamp = Math.floor(Math.random() * 0xffffffff);
      const txSsrc = Math.floor(Math.random() * 0xffffffff);
      let micRemainder = Buffer.alloc(0);

      const cleanup = async (reason: string) => {
        if (closed) return;
        closed = true;
        try {
          if (mediaFacet && published) {
            await mediaFacet.unpublish(source, reason).catch(() => {});
          }
          await mind
            .cd(callContextPath)
            .append({ type: "call/leave-requested", payload: { page } })
            .catch(() => {});
          if (subscription) await subscription.unsubscribe().catch(() => {});
        } finally {
          void pubPc?.close();
          void subPc?.close();
          pubPc = null;
          subPc = null;
          opusEnc.delete();
          opusDec.delete();
          callOptions.onFact?.({
            type: "events.iterate.com/voice-agent/call-ended",
            payload: { reason },
          });
          callOptions.onEnded?.(reason);
          ended.resolve();
        }
      };

      const pullTrack = async (
        iceServers: Array<{ urls: string; username?: string; credential?: string }>,
        addr: { context: string; source: string; track: string },
      ) => {
        if (closed || !mediaFacet) return;
        const key = `${addr.context}#${addr.source}:${addr.track}`;
        if (key === subscribedKey) return;
        subscribedKey = key;

        const pulled = await mediaFacet.pull({
          tracks: [addr],
          ...(subSessionId ? { subscriberSessionId: subSessionId } : {}),
        });
        subSessionId = pulled.subscriberSessionId;

        if (!subPc) {
          subPc = new RTCPeerConnection({ iceServers });
          subPc.ontrack = (ev) => {
            ev.track.onReceiveRtp.subscribe((rtp) => {
              if (closed || !rtp.payload || rtp.payload.length === 0) return;
              try {
                const decoded48k = opusDec.decode(rtp.payload);
                const pcm48k = new Int16Array(
                  decoded48k.buffer,
                  decoded48k.byteOffset,
                  Math.floor(decoded48k.byteLength / 2),
                );
                const pcm16k = downsample48kTo16k(pcm48k);
                const b64 = Buffer.from(
                  pcm16k.buffer,
                  pcm16k.byteOffset,
                  pcm16k.byteLength,
                ).toString("base64");
                stats.spkChunksReceived += 1;
                stats.spkMsReceived += (pcm16k.length / 16000) * 1000;
                callOptions.onSpeakerFrame({ pcm: b64 });
              } catch {
                /* ignore malformed RTP frame */
              }
            });
          };
        }

        await subPc.setRemoteDescription({ type: "offer", sdp: pulled.sdp });
        const answer = await subPc.createAnswer();
        await subPc.setLocalDescription(answer);
        await mediaFacet.renegotiate({
          subscriberSessionId: subSessionId,
          sdp: udpOnlySdp(subPc.localDescription?.sdp ?? answer.sdp),
        });
      };

      void (async () => {
        try {
          const ctx = mind.cd(callContextPath);
          mediaFacet = await ctx.facets.get("media");
          const rawIce = await mediaFacet.iceServers();
          const iceServers = normalizeIceServers(rawIce);

          subscription = await ctx.subscribe(
            {
              name: page,
              consumes: [
                "media/track-changed",
                "call/ended",
                "events.iterate.com/voice-agent/utterance-transcribed",
                "events.iterate.com/voice-agent/answer-transcribed",
                "events.iterate.com/voice-agent/provider-error-reported",
              ],
            },
            (events) => {
              for (const ev of events) {
                if (ev.type === "call/ended") {
                  void cleanup("call-ended");
                  return;
                }
                if (ev.type === "media/track-changed" && ev.payload) {
                  const p = ev.payload as {
                    on?: boolean;
                    kind?: string;
                    context?: string;
                    source?: string;
                    track?: string;
                  };
                  if (p.on && p.kind === "audio" && p.source && p.source !== source && p.track) {
                    void pullTrack(iceServers, {
                      context: p.context ?? callContextPath,
                      source: p.source,
                      track: p.track,
                    }).catch((err) => {
                      callOptions.onFact?.({
                        type: "events.iterate.com/voice-agent/provider-error-reported",
                        payload: { message: `pull failed: ${String(err)}` },
                      });
                    });
                  }
                } else if (
                  ev.type === "events.iterate.com/voice-agent/utterance-transcribed" ||
                  ev.type === "events.iterate.com/voice-agent/answer-transcribed"
                ) {
                  callOptions.onFact?.({
                    type: ev.type,
                    payload: { text: typeof ev.payload?.text === "string" ? ev.payload.text : "" },
                  });
                } else if (ev.type === "events.iterate.com/voice-agent/provider-error-reported") {
                  callOptions.onFact?.({
                    type: ev.type,
                    payload: {
                      message: typeof ev.payload?.message === "string" ? ev.payload.message : "",
                    },
                  });
                }
              }
            },
          );

          await ctx.append([
            { type: "call/join-requested", payload: { page, name: options.client } },
            { type: "voice/session-requested", payload: { facet: voiceFacet } },
          ]);

          pubPc = new RTCPeerConnection({ iceServers });
          pubPc.addTransceiver(txTrack, { direction: "sendonly" });
          const offer = await pubPc.createOffer();
          await pubPc.setLocalDescription(offer);
          const localSdp = udpOnlySdp(pubPc.localDescription?.sdp ?? offer.sdp);
          const mid = extractAudioMid(localSdp);

          const pub = await mediaFacet.publish(source, {
            sdp: localSdp,
            tracks: [{ track: "mic", kind: "audio", mid }],
            page,
            label: options.client,
          });
          published = true;
          await pubPc.setRemoteDescription({ type: "answer", sdp: pub.sdp });
          await mediaFacet.confirm(source, pub.sessionId);

          // Subscribe to any remote audio track already live in this call.
          const snap = await mediaFacet.snapshot();
          const sources = snap?.state?.sources ?? {};
          for (const s of Object.values(sources)) {
            if (!s.live || !s.source || s.source === source || !s.tracks) continue;
            const audioTrack = Object.values(s.tracks).find((t) => t.kind === "audio");
            if (audioTrack) {
              await pullTrack(iceServers, {
                context: s.context ?? callContextPath,
                source: s.source,
                track: audioTrack.track,
              });
              break;
            }
          }

          callOptions.onFact?.({
            type: "events.iterate.com/voice-agent/conversation-accepted",
            payload: { page, source },
          });
          pressed.resolve();
        } catch (err) {
          pressed.reject(err);
          await cleanup(`connect-failed:${String(err)}`);
        }
      })();

      return {
        activation,
        pressed: pressed.promise,
        ended: ended.promise,
        stats,
        sendMicFrame(pcm16kBase64: string) {
          if (closed || !published) {
            stats.micFramesDropped += 1;
            return;
          }
          try {
            const chunk = Buffer.from(pcm16kBase64, "base64");
            micRemainder = micRemainder.length ? Buffer.concat([micRemainder, chunk]) : chunk;
            const FRAME_16K_BYTES = 640; // 20 ms at 16 kHz mono PCM16
            while (micRemainder.length >= FRAME_16K_BYTES) {
              const slice = micRemainder.subarray(0, FRAME_16K_BYTES);
              micRemainder = micRemainder.subarray(FRAME_16K_BYTES);
              const pcm16k = new Int16Array(slice.buffer, slice.byteOffset, FRAME_16K_BYTES / 2);
              const pcm48k = upsample16kTo48k(pcm16k);
              const opusPayload = opusEnc.encode(
                Buffer.from(pcm48k.buffer, pcm48k.byteOffset, pcm48k.byteLength),
                960,
              );
              const header = new RtpHeader({
                version: 2,
                padding: false,
                extension: false,
                marker: false,
                payloadType: 111,
                sequenceNumber: txSeq & 0xffff,
                timestamp: txTimestamp >>> 0,
                ssrc: txSsrc >>> 0,
              });
              txSeq = (txSeq + 1) & 0xffff;
              txTimestamp = (txTimestamp + 960) >>> 0;
              txTrack.writeRtp(new RtpPacket(header, opusPayload));
              stats.micFramesSent += 1;
            }
          } catch {
            stats.micFramesFailed += 1;
          }
        },
        async speak(text: string) {
          if (closed) return;
          await mind.cd(callContextPath).append({
            type: "events.iterate.com/agent/context-added",
            payload: {
              role: "user",
              actor: { type: "system" },
              content: `Say this verbatim now: ${text}`,
              llmRequestPolicy: { behaviour: "trigger-request" },
            },
          });
        },
        async hangUp(reason = "hangup") {
          await cleanup(reason);
        },
        async end(reason = "hangup") {
          await cleanup(reason);
        },
      };
    },
    close() {
      /* stateless per-device wrapper; individual calls clean up on end() */
    },
  };

  return device;
}
