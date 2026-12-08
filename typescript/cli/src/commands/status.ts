import { type CommandModuleWithContext } from '../context/types.js';
import { checkMessageStatus } from '../status/message.js';
import { writeMessageStatusReport } from '../status/report.js';

import { type MessageOptionsArgTypes, messageOptions } from './send.js';

export const statusCommand: CommandModuleWithContext<
  MessageOptionsArgTypes & { id?: string; dispatchTx?: string; statusFile?: string }
> = {
  command: 'status',
  describe: 'Check status of a message',
  builder: {
    ...messageOptions,
    id: {
      type: 'string',
      description: 'Message ID',
    },
    statusFile: {
      type: 'string',
      description: 'Write a versioned, read-only JSON report to a new file (requires origin and dispatchTx; cannot relay)',
    },
    dispatchTx: {
      type: 'string',
      description: 'Dispatch transaction hash',
    },
  },
  handler: async ({ context, origin, id, relay, dispatchTx, statusFile }) => {
    if (statusFile !== undefined) {
      if (!statusFile || !origin || !dispatchTx || relay) {
        throw new Error('--status-file requires a path, --origin and --dispatch-tx, without --relay');
      }
      const complete = await writeMessageStatusReport({
        context,
        origin,
        dispatchTx,
        messageId: id,
        output: statusFile,
      });
      process.exit(complete ? 0 : 1);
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
