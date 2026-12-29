import { SubductionBackend } from '@automerge/automerge-repo-subduction/base64';
import { MessageChannelNetworkAdapter } from '@automerge/automerge-repo-subduction-network-messagechannel';

// One in-memory relay per project. Each tab owns its durable filesystem adapter.
const backend = new SubductionBackend();
self.addEventListener('connect', (event) => {
	for (const port of (event as MessageEvent).ports) {
		backend.addNetworkAdapter(new MessageChannelNetworkAdapter(port));
	}
});
