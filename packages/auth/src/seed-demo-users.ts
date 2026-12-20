import { userExistsByEmail } from '@svg-table/db';

import { demoUsers } from './demo-users';
import { auth } from './server';

async function main() {
	for (const demoUser of demoUsers) {
		if (await userExistsByEmail(demoUser.email)) {
			console.log(`Demo user already exists: ${demoUser.email}`);
			continue;
		}

		await auth.api.signUpEmail({
			body: demoUser
		});

		console.log(`Seeded demo user: ${demoUser.email}`);
	}
}

main()
	.then(() => process.exit(0))
	.catch((error) => {
		console.error(error);
		process.exit(1);
	});
