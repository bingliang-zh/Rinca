import { Code, ConnectError, createClient } from '@connectrpc/connect';
import { createConnectTransport } from '@connectrpc/connect-node';
import type { Client, Transport } from '@connectrpc/connect';
import type { DescMessage, MessageShape } from '@bufbuild/protobuf';
import { createValidator } from '@bufbuild/protovalidate';
// The generated files are ESM, which the CommonJS server loads through
// require(esm) on Node 22.12+; the physical gen/ts path keeps the node10
// module resolution the rest of the server uses.
import { HardwareMonitorService } from '@hub/proto/gen/hub/hardware/monitor/v1/snapshot_pb';
import { HardwareControlService } from '@hub/proto/gen/hub/hardware/control/v1/control_pb';

// The agents expose one encoding: the Connect surface described by proto/.
// Generated types plus Protovalidate rules are the contract on both sides, so
// the Hub never keeps a second table of field names or enum spellings.

const MAX_RESPONSE_BYTES = 1024 * 1024;
const validator = createValidator();

export type HardwareMonitorClient = Client<typeof HardwareMonitorService>;
export type HardwareControlClient = Client<typeof HardwareControlService>;

/** Raised when an inbound message breaks the contract the Hub shares with agents. */
export class HardwareContractError extends Error {
  constructor(detail: string) {
    super(detail);
    this.name = 'HardwareContractError';
  }
}

/** Validates an agent message against the shared contract rules. */
export function validateHardwareContract<Desc extends DescMessage>(
  schema: Desc,
  message: MessageShape<Desc>,
): void {
  const result = validator.validate(schema, message);
  if (result.kind !== 'valid') {
    throw new HardwareContractError(result.error.message);
  }
}

function transport(baseUrl: string): Transport {
  // The agents listen on plain HTTP/1.1 on localhost, so the response cap is
  // the only transport-level bound: the contract itself bounds every field.
  return createConnectTransport({
    baseUrl,
    httpVersion: '1.1',
    // JSON keeps the wire readable in agent logs and test fixtures; the
    // snapshots are small enough that the size difference is irrelevant.
    useBinaryFormat: false,
    readMaxBytes: MAX_RESPONSE_BYTES,
  });
}

export function hardwareMonitorClient(baseUrl: string): HardwareMonitorClient {
  return createClient(HardwareMonitorService, transport(baseUrl));
}

export function hardwareControlClient(baseUrl: string): HardwareControlClient {
  return createClient(HardwareControlService, transport(baseUrl));
}

/** Maps a failed poll onto the bounded error codes the Hub stores and shows. */
export function hardwarePollErrorCode(error: unknown): string {
  if (error instanceof HardwareContractError) return 'invalid_snapshot';
  if (error instanceof ConnectError) {
    if (error.code === Code.DeadlineExceeded || error.code === Code.Canceled) return 'timeout';
    if (error.code === Code.ResourceExhausted) return 'response_too_large';
  }
  return 'unavailable';
}
