import { type CommandModule } from 'yargs';

import { log, logBlue, logCommandHeader, logGreen } from '../logger.js';
import {
  ZERO_ADDRESS_20,
  ZERO_BYTES32,
  computeEndpointId,
  encodeWeb2Request,
} from '../web2/codec.js';
import { bytesToHex, hexToBytes } from '../web2/keccak.js';
import { DEFAULT_WEB2_DOMAIN, Web2HttpMethod } from '../web2/types.js';

const METHOD_MAP: Record<string, Web2HttpMethod> = {
  GET: Web2HttpMethod.GET,
  POST: Web2HttpMethod.POST,
  PUT: Web2HttpMethod.PUT,
  PATCH: Web2HttpMethod.PATCH,
  DELETE: Web2HttpMethod.DELETE,
};

const encodeCmd: CommandModule<
  object,
  {
    url: string;
    method: string;
    headers: string;
    payload: string;
    callback: string;
    gasLimit: number;
    salt: string;
    web2Domain: number;
  }
> = {
  command: 'encode-request',
  describe:
    'Encode a Web2 HTTP write/read request body and destination endpoint bytes32 for Mailbox.dispatch',
  builder: {
    url: { type: 'string', demandOption: true, describe: 'Target HTTPS API URL' },
    method: {
      type: 'string',
      choices: Object.keys(METHOD_MAP),
      default: 'GET',
    },
    headers: {
      type: 'string',
      default: '{}',
      describe: 'JSON object of HTTP headers',
    },
    payload: {
      type: 'string',
      default: '',
      describe: 'UTF-8 string or 0x-hex request payload',
    },
    callback: {
      type: 'string',
      default: ZERO_ADDRESS_20,
      describe: '20-byte callback contract address (0x00..00 for fire-and-forget write)',
    },
    'gas-limit': { type: 'number', default: 250000 },
    salt: { type: 'string', default: ZERO_BYTES32 },
    'web2-domain': { type: 'number', default: DEFAULT_WEB2_DOMAIN },
  },
  handler: (argv) => {
    logCommandHeader('Hyperlane Web2 Mailbox Request Encoder');
    const rawPayload = argv.payload.startsWith('0x')
      ? hexToBytes(argv.payload)
      : new TextEncoder().encode(argv.payload);
    const endpointId = computeEndpointId(argv.url);
    const body = encodeWeb2Request({
      method: METHOD_MAP[argv.method.toUpperCase()] ?? Web2HttpMethod.GET,
      callbackRecipient: argv.callback,
      callbackGasLimit: argv.gasLimit,
      salt: argv.salt,
      url: argv.url,
      headersJson: argv.headers,
      payload: rawPayload,
    });
    logBlue(`Web2 Domain ID : ${argv.web2Domain} (0x${argv.web2Domain.toString(16)})`);
    logBlue(`Endpoint ID    : ${endpointId}`);
    logGreen(`Message Body   : ${bytesToHex(body)}`);
  },
};

export const web2Command: CommandModule = {
  command: 'web2',
  describe: 'Encode and relay Web2 HTTP write/read calls over Hyperlane Mailbox & ISM',
  builder: (yargs) => yargs.command(encodeCmd).version(false).demandCommand(),
  handler: () => log('Command required'),
};
