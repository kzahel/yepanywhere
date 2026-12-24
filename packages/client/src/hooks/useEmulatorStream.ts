import type {
  DeviceServerMessage,
  DeviceStreamProfileEvent,
  DeviceType,
  RemoteClientMessage,
} from "@yep-anywhere/shared";
import { useCallback, useEffect, useRef, useState } from "react";
import { useCurrentSourceRuntime } from "../contexts/SourceRuntimeContext";
import type { DeviceSignalingChannel } from "../lib/transport";
import { debugLog } from "../lib/diagnostics/debugLog";
import { generateUUID } from "../lib/uuid";
import { QUALITY_TO_CRF, getEmulatorSettings } from "./useEmulatorSettings";

const LOG_PREFIX = "[DeviceStream]";
const MAX_PROFILE_EVENT_HISTORY = 8;

type EmulatorConnectionState =
  | "idle"
  | "connecting"
  | "connected"
  | "disconnected"
  | "failed";

interface EmulatorProfileEvent extends DeviceStreamProfileEvent {
  receivedAt: number;
}

interface UseEmulatorStreamResult {
  /** Ref to attach to a <video> element */
  remoteStream: MediaStream | null;
  /** WebRTC DataChannel for touch/key input */
  dataChannel: RTCDataChannel | null;
  /** RTCPeerConnection for diagnostics (getStats) */
  peerConnection: RTCPeerConnection | null;
  /** Current connection state */
  connectionState: EmulatorConnectionState;
  /** Error message if connection failed */
  error: string | null;
  /** Most recent adaptive profile event from server/sidecar */
  latestProfileEvent: DeviceStreamProfileEvent | null;
  /** Most recent adaptive profile events (newest first, bounded). */
  profileEventHistory: EmulatorProfileEvent[];
  /** Start streaming from the specified device */
  connect: (device: { id: string; type?: DeviceType }) => void;
  /** Stop streaming */
  disconnect: () => void;
}

type ProfileTelemetryWindow = Window & {
  __YEP_DEVICE_STREAM_PROFILE_EVENTS__?: DeviceStreamProfileEvent[];
};

function resetProfileTelemetrySink() {
  if (typeof window === "undefined") return;
  (window as ProfileTelemetryWindow).__YEP_DEVICE_STREAM_PROFILE_EVENTS__ = [];
}

function publishProfileTelemetry(event: DeviceStreamProfileEvent) {
  if (typeof window === "undefined") return;
  const w = window as ProfileTelemetryWindow;
  const existing = w.__YEP_DEVICE_STREAM_PROFILE_EVENTS__ ?? [];
  existing.push(event);
  w.__YEP_DEVICE_STREAM_PROFILE_EVENTS__ = existing;
  window.dispatchEvent(
    new CustomEvent<DeviceStreamProfileEvent>(
      "yep:device_stream_profile_event",
      { detail: event },
    ),
  );
}

function sendDeviceMessage(
  channel: DeviceSignalingChannel,
  msg: RemoteClientMessage,
): Promise<void> {
  try {
    return Promise.resolve(channel.send(msg));
  } catch (error) {
    return Promise.reject(error);
  }
}

/**
 * Hook that manages WebRTC peer connection and signaling for emulator streaming.
 *
 * Signaling flow:
 * 1. Client sends device_stream_start via relay
 * 2. Server/sidecar responds with device_webrtc_offer (SDP)
 * 3. Client creates RTCPeerConnection, sets remote description, creates answer
 * 4. Client sends device_webrtc_answer
 * 5. ICE candidates exchanged bidirectionally
 * 6. WebRTC P2P established (video + data channel)
 */
export function useEmulatorStream(): UseEmulatorStreamResult {
  const transport = useCurrentSourceRuntime().transport;
  const deviceChannel = transport.capabilities.device;
  const [remoteStream, setRemoteStream] = useState<MediaStream | null>(null);
  const [dataChannel, setDataChannel] = useState<RTCDataChannel | null>(null);
  const [connectionState, setConnectionState] =
    useState<EmulatorConnectionState>("idle");
  const [error, setError] = useState<string | null>(null);
  const [latestProfileEvent, setLatestProfileEvent] =
    useState<DeviceStreamProfileEvent | null>(null);
  const [profileEventHistory, setProfileEventHistory] = useState<
    EmulatorProfileEvent[]
  >([]);

  const pcRef = useRef<RTCPeerConnection | null>(null);
  const sessionIdRef = useRef<string | null>(null);
  const sessionChannelRef = useRef<DeviceSignalingChannel | null>(null);
  const unsubRef = useRef<(() => void) | null>(null);

  const disconnect = useCallback(() => {
    const sid = sessionIdRef.current;
    debugLog(`${LOG_PREFIX} disconnect() called, session=${sid}`);

    // Send stop message
    if (sid) {
      const channel = sessionChannelRef.current;
      if (channel) {
        void sendDeviceMessage(channel, {
          type: "device_stream_stop",
          sessionId: sid,
        }).catch(() => {
          // Best effort; the source may already be detached.
        });
      }
    }

    // Close peer connection
    if (pcRef.current) {
      const pc = pcRef.current;
      debugLog(
        `${LOG_PREFIX} closing RTCPeerConnection (state=${pc.connectionState}, ice=${pc.iceConnectionState})`,
      );
      pc.close();
      pcRef.current = null;
    }

    // Unsubscribe from emulator messages
    if (unsubRef.current) {
      unsubRef.current();
      unsubRef.current = null;
    }

    sessionIdRef.current = null;
    sessionChannelRef.current = null;
    setRemoteStream(null);
    setDataChannel(null);
    setConnectionState("idle");
    setError(null);
    setLatestProfileEvent(null);
    setProfileEventHistory([]);
  }, []);

  const connect = useCallback(
    (device: { id: string; type?: DeviceType }) => {
      // Clean up any existing connection
      disconnect();

      const channel = deviceChannel;
      if (!channel) {
        setConnectionState("failed");
        setError("Device streaming is not available for this source");
        return;
      }

      const sessionId = generateUUID();
      sessionIdRef.current = sessionId;
      sessionChannelRef.current = channel;
      const sid = sessionId.slice(0, 8);
      debugLog(
        `${LOG_PREFIX} connect(deviceId=${device.id}, type=${device.type ?? "unknown"}, session=${sid})`,
      );
      setConnectionState("connecting");
      setError(null);
      setLatestProfileEvent(null);
      setProfileEventHistory([]);
      resetProfileTelemetrySink();

      // Create RTCPeerConnection
      const pc = new RTCPeerConnection({
        iceServers: [{ urls: "stun:stun.l.google.com:19302" }],
      });
      pcRef.current = pc;

      // Handle remote stream
      pc.ontrack = (event) => {
        const track = event.track;
        debugLog(
          `${LOG_PREFIX} [${sid}] ontrack: kind=${track.kind} id=${track.id} readyState=${track.readyState} muted=${track.muted}`,
        );
        if (event.streams[0]) {
          setRemoteStream(event.streams[0]);
        }
        // Monitor track lifecycle
        track.onmute = () =>
          console.warn(`${LOG_PREFIX} [${sid}] track MUTED: ${track.id}`);
        track.onunmute = () =>
          debugLog(`${LOG_PREFIX} [${sid}] track unmuted: ${track.id}`);
        track.onended = () =>
          console.warn(`${LOG_PREFIX} [${sid}] track ENDED: ${track.id}`);
      };

      // Handle data channel from sidecar
      pc.ondatachannel = (event) => {
        const dc = event.channel;
        debugLog(
          `${LOG_PREFIX} [${sid}] ondatachannel: label=${dc.label} id=${dc.id}`,
        );
        dc.onopen = () => {
          debugLog(`${LOG_PREFIX} [${sid}] DataChannel "${dc.label}" opened`);
          setDataChannel(dc);
        };
        dc.onclose = () => {
          console.warn(
            `${LOG_PREFIX} [${sid}] DataChannel "${dc.label}" closed`,
          );
          setDataChannel(null);
        };
        dc.onerror = (ev) => {
          console.error(
            `${LOG_PREFIX} [${sid}] DataChannel "${dc.label}" error:`,
            ev,
          );
        };
      };

      // Connection state tracking
      pc.onconnectionstatechange = () => {
        debugLog(
          `${LOG_PREFIX} [${sid}] connectionState: ${pc.connectionState}`,
        );
        switch (pc.connectionState) {
          case "connected":
            setConnectionState("connected");
            break;
          case "disconnected":
            setConnectionState("disconnected");
            break;
          case "failed":
            setConnectionState("failed");
            setError("WebRTC connection failed");
            break;
          case "closed":
            setConnectionState("disconnected");
            break;
        }
      };

      // ICE connection state (more granular than connectionState)
      pc.oniceconnectionstatechange = () => {
        debugLog(
          `${LOG_PREFIX} [${sid}] iceConnectionState: ${pc.iceConnectionState}`,
        );
      };

      // ICE gathering state
      pc.onicegatheringstatechange = () => {
        debugLog(
          `${LOG_PREFIX} [${sid}] iceGatheringState: ${pc.iceGatheringState}`,
        );
      };

      // Signaling state
      pc.onsignalingstatechange = () => {
        debugLog(`${LOG_PREFIX} [${sid}] signalingState: ${pc.signalingState}`);
      };

      // Send ICE candidates to sidecar via relay
      pc.onicecandidate = (event) => {
        if (event.candidate) {
          debugLog(
            `${LOG_PREFIX} [${sid}] sending ICE candidate: ${event.candidate.candidate.slice(0, 60)}...`,
          );
        } else {
          debugLog(
            `${LOG_PREFIX} [${sid}] ICE gathering complete (null candidate)`,
          );
        }
        void sendDeviceMessage(channel, {
          type: "device_ice_candidate",
          sessionId,
          candidate: event.candidate
            ? {
                candidate: event.candidate.candidate,
                sdpMid: event.candidate.sdpMid,
                sdpMLineIndex: event.candidate.sdpMLineIndex,
                usernameFragment: event.candidate.usernameFragment,
              }
            : null,
        }).catch((err: unknown) => {
          setConnectionState("failed");
          setError(
            `Connection failed: ${err instanceof Error ? err.message : String(err)}`,
          );
        });
      };

      // Listen for signaling messages from server
      const handleSignal = async (msg: DeviceServerMessage) => {
        if (msg.sessionId !== sessionId) return;

        switch (msg.type) {
          case "device_webrtc_offer": {
            debugLog(
              `${LOG_PREFIX} [${sid}] received SDP offer (${msg.sdp.length} bytes)`,
            );
            try {
              await pc.setRemoteDescription({
                type: "offer",
                sdp: msg.sdp,
              });
              const answer = await pc.createAnswer();
              await pc.setLocalDescription(answer);
              debugLog(
                `${LOG_PREFIX} [${sid}] sent SDP answer (${(answer.sdp ?? "").length} bytes)`,
              );
              await sendDeviceMessage(channel, {
                type: "device_webrtc_answer",
                sessionId,
                sdp: answer.sdp ?? "",
              });
            } catch (err) {
              console.error(
                `${LOG_PREFIX} [${sid}] SDP negotiation failed:`,
                err,
              );
              setConnectionState("failed");
              setError(
                `WebRTC negotiation failed: ${err instanceof Error ? err.message : String(err)}`,
              );
            }
            break;
          }

          case "device_ice_candidate_event": {
            if (msg.candidate) {
              debugLog(`${LOG_PREFIX} [${sid}] received remote ICE candidate`);
              try {
                await pc.addIceCandidate(msg.candidate);
              } catch (err) {
                console.warn(
                  `${LOG_PREFIX} [${sid}] failed to add ICE candidate:`,
                  err,
                );
              }
            } else {
              debugLog(`${LOG_PREFIX} [${sid}] remote ICE gathering complete`);
            }
            break;
          }

          case "device_session_state": {
            debugLog(
              `${LOG_PREFIX} [${sid}] server session state: ${msg.state}${msg.error ? ` error=${msg.error}` : ""}`,
            );
            if (msg.state === "failed" || msg.state === "disconnected") {
              setConnectionState(msg.state);
              if (msg.error) setError(msg.error);
            }
            break;
          }

          case "device_stream_profile_event": {
            debugLog(
              `${LOG_PREFIX} [${sid}] stream profile event: ${msg.direction} tier=${msg.tier}/${msg.totalTiers} ${msg.width}x${msg.height}@${msg.fps} bitrate=${msg.bitrate}`,
            );
            const enriched = {
              ...msg,
              receivedAt: Date.now(),
            } satisfies EmulatorProfileEvent;
            setLatestProfileEvent(msg);
            setProfileEventHistory((prev) =>
              [enriched, ...prev].slice(0, MAX_PROFILE_EVENT_HISTORY),
            );
            publishProfileTelemetry(msg);
            break;
          }
        }
      };
      unsubRef.current = channel.onMessage((msg) => void handleSignal(msg));

      const sendStart = async () => {
        const { maxFps, maxWidth, quality } = getEmulatorSettings();
        const crf = QUALITY_TO_CRF[quality];
        debugLog(
          `${LOG_PREFIX} [${sid}] sending device_stream_start fps=${maxFps} width=${maxWidth} quality=${quality}(crf=${crf})`,
        );
        await sendDeviceMessage(channel, {
          type: "device_stream_start",
          sessionId,
          deviceId: device.id,
          deviceType: device.type,
          options: { maxFps, maxWidth, quality: crf },
        });
      };
      Promise.resolve()
        .then(async () => {
          if (transport.status.getSnapshot().state !== "ready") {
            await transport.reconnect();
          }
          await sendStart();
        })
        .catch((err: unknown) => {
          console.error(`${LOG_PREFIX} [${sid}] device signaling failed:`, err);
          setConnectionState("failed");
          setError(
            `Connection failed: ${err instanceof Error ? err.message : String(err)}`,
          );
        });
    },
    [deviceChannel, disconnect, transport],
  );

  // A stream belongs to the source channel that created it. Tear it down
  // before adopting a replacement channel so the stop message and
  // subscription cleanup cannot leak across source boundaries.
  useEffect(() => {
    const activeChannel = sessionChannelRef.current;
    if (activeChannel && activeChannel !== deviceChannel) {
      disconnect();
    }
  }, [deviceChannel, disconnect]);

  // Cleanup on unmount
  useEffect(() => {
    return () => {
      if (pcRef.current) {
        pcRef.current.close();
        pcRef.current = null;
      }
      if (unsubRef.current) {
        unsubRef.current();
        unsubRef.current = null;
      }
      // Send stop if we have a session
      if (sessionIdRef.current) {
        const channel = sessionChannelRef.current;
        if (channel) {
          void sendDeviceMessage(channel, {
            type: "device_stream_stop",
            sessionId: sessionIdRef.current,
          }).catch(() => {
            // Best-effort
          });
        }
      }
    };
  }, []);

  return {
    remoteStream,
    dataChannel,
    peerConnection: pcRef.current,
    connectionState,
    error,
    latestProfileEvent,
    profileEventHistory,
    connect,
    disconnect,
  };
}
