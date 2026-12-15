import { createBLAKE3 } from 'hash-wasm';

const hasher = createBLAKE3();
self.onmessage = async ({ data }: MessageEvent<Uint8Array>) => {
	try {
		self.postMessage((await hasher).init().update(data).digest('hex'));
	} catch (error) {
		self.postMessage({ error: String(error) });
	}
};
