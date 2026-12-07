import { type CommandModuleWithContext } from '../context/types.js';
import { checkMessageStatus, getMessageStatusRecords } from '../status/message.js';

import { type MessageOptionsArgTypes, messageOptions } from './send.js';

export const statusCommand: CommandModuleWithContext<
  MessageOptionsArgTypes & { id?: string } & { dispatchTx?: string; json?: boolean }
> = {
  command: 'status',
  describe: 'Check status of a message',
  builder: {
    ...messageOptions,
    id: {
      type: 'string',
      description: 'Message ID',
    },
    json: {
      type: 'boolean',
      default: false,
      description: 'Return read-only message status as JSON without prompts',
    },
    dispatchTx: {
      type: 'string',
      description: 'Dispatch transaction hash',
    },
  },
  handler: async ({ context, origin, id, relay, dispatchTx, json }) => {
    if (json) {
      if (!origin || (!id && !dispatchTx) || relay) {
        throw new Error('--json requires --origin and --id or --dispatchTx, and cannot be combined with --relay');
      }
      const report = await getMessageStatusRecords({ context, origin, messageId: id, dispatchTx });
      console.log(JSON.stringify(report));
      process.exitCode = report.status === 'ok' ? 0 : 1;
      return;
    }
    await checkMessageStatus({
      context,
      dispatchTx,
      messageId: id,
      origin,
      selfRelay: relay,
    });
    process.exit(0);
  },
};
