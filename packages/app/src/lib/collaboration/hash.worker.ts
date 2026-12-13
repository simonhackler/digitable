import { blake3 } from '@noble/hashes/blake3.js';
import { bytesToHex } from '@noble/hashes/utils.js';

self.onmessage = ({ data }: MessageEvent<Uint8Array>) => {
	self.postMessage(bytesToHex(blake3(data)));
};
