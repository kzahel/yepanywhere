import { randomBytes, randomUUID } from "node:crypto";
import type {
  RelayHttpMethod,
  RelayResponse,
  SrpServerChallenge,
  SrpServerVerify,
  SrpSessionResumeChallenge,
  SrpSessionResumed,
} from "@yep-anywhere/shared";
import {
  SRPClientSession,
  SRPParameters,
  SRPRoutines,
  bigIntToArrayBuffer,
} from "tssrp6a";
import type WebSocket from "ws";
import {
  decryptBinaryEnvelope,
  deriveSecretboxKey,
  deriveTransportKey,
  encrypt,
  encryptToBinaryEnvelope,
} from "../../src/crypto/index.js";

const SRP_ROUTINES = new SRPRoutines(new SRPParameters());

/** What a client saves to log in again without the password. */
export interface SavedSrpLogin {
  identity: string;
  sessionId: string;
  baseSessionKey: Uint8Array;
}

export interface SrpTunnel {
  login: SavedSrpLogin;
  request: (
    method: RelayHttpMethod,
    path: string,
    body?: unknown,
  ) => Promise<RelayResponse>;
}

/** Send one handshake message and take the next reply, refusals included. */
function exchange<T extends { type: string }>(
  ws: WebSocket,
  message: unknown,
  expected: T["type"],
): Promise<T> {
  return new Promise((resolve, reject) => {
    const settle = (finish: () => void) => {
      ws.off("message", onMessage);
      ws.off("close", onClose);
      finish();
    };
    const onMessage = (data: WebSocket.RawData) =>
      settle(() => {
        const reply = JSON.parse(data.toString()) as T;
        if (reply.type === expected) resolve(reply);
        else reject(new Error(`SRP refused: ${JSON.stringify(reply)}`));
      });
    const onClose = (code: number) =>
      settle(() => reject(new Error(`SRP socket closed: ${code}`)));
    ws.on("message", onMessage);
    ws.on("close", onClose);
    ws.send(JSON.stringify(message));
  });
}

function openTunnel(
  ws: WebSocket,
  login: SavedSrpLogin,
  transportNonce: string,
): SrpTunnel {
  const key = deriveTransportKey(login.baseSessionKey, transportNonce);
  let seq = 0;
  return {
    login,
    request: (method, path, body) =>
      new Promise((resolve, reject) => {
        const id = randomUUID();
        const settle = (finish: () => void) => {
          ws.off("message", onMessage);
          ws.off("close", onClose);
          finish();
        };
        const onMessage = (data: WebSocket.RawData) => {
          const text = decryptBinaryEnvelope(data as Buffer, key);
          const msg = text && JSON.parse(text).msg;
          if (msg && msg.type === "response" && msg.id === id)
            settle(() => resolve(msg));
        };
        const onClose = (code: number) =>
          settle(() => reject(new Error(`Closed before response: ${code}`)));
        ws.on("message", onMessage);
        ws.on("close", onClose);
        const msg = { type: "request", id, method, path, body };
        ws.send(
          encryptToBinaryEnvelope(JSON.stringify({ seq: seq++, msg }), key),
        );
      }),
  };
}

/** Log in with a password. Rejects with the server's refusal. */
export async function srpLogin(
  ws: WebSocket,
  identity: string,
  password: string,
): Promise<SrpTunnel> {
  const step1 = await new SRPClientSession(SRP_ROUTINES).step1(
    identity,
    password,
  );
  const challenge = await exchange<SrpServerChallenge>(
    ws,
    { type: "srp_hello", identity },
    "srp_challenge",
  );
  const step2 = await step1.step2(
    BigInt(`0x${challenge.salt}`),
    BigInt(`0x${challenge.B}`),
  );
  const verify = await exchange<SrpServerVerify>(
    ws,
    {
      type: "srp_proof",
      A: step2.A.toString(16),
      M1: step2.M1.toString(16),
    },
    "srp_verify",
  );
  await step2.step3(BigInt(`0x${verify.M2}`));
  if (!verify.transportNonce || !verify.sessionId)
    throw new Error("Expected a session in SRP verify");
  return openTunnel(
    ws,
    {
      identity,
      sessionId: verify.sessionId,
      baseSessionKey: deriveSecretboxKey(
        new Uint8Array(bigIntToArrayBuffer(step2.S)),
      ),
    },
    verify.transportNonce,
  );
}

/** Log in from a saved session. Rejects with the server's refusal. */
export async function srpResume(
  ws: WebSocket,
  login: SavedSrpLogin,
  beforeProof?: () => Promise<unknown>,
): Promise<SrpTunnel> {
  const { identity, sessionId, baseSessionKey } = login;
  const challenge = await exchange<SrpSessionResumeChallenge>(
    ws,
    {
      type: "srp_resume_init",
      identity,
      sessionId,
      clientNonce: randomBytes(24).toString("base64"),
    },
    "srp_resume_challenge",
  );
  await beforeProof?.();
  const proof = encrypt(
    JSON.stringify({
      timestamp: Date.now(),
      sessionId,
      challenge: challenge.nonce,
    }),
    baseSessionKey,
  );
  const resumed = await exchange<SrpSessionResumed>(
    ws,
    { type: "srp_resume", identity, sessionId, proof: JSON.stringify(proof) },
    "srp_resumed",
  );
  if (!resumed.transportNonce) throw new Error("Expected a transport nonce");
  return openTunnel(ws, login, resumed.transportNonce);
}
