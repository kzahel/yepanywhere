// Provider source discovery follows this declaration when resolving the host's
// imports. Include the module containing the native helper in that fingerprint.
import "./provider-windows-process.mjs";

export function captureProcessIdentity(pid?: number): {
  pid: number;
  startTime: string;
};

export function processIdentityState(target: {
  pid: number;
  startTime: string;
}): "absent" | "same" | "different";

export function isNamedPipePath(value: unknown): boolean;

export function windowsProviderHostCapability():
  | { supported: true }
  | { supported: false; reason: string };
