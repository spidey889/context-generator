# Legacy extension controls

Updated extensions no longer fetch remote controls or apply the transfer, orb, JSON capture or automatic-paste pause switches. On update the worker clears only the retired minute alarm. Local preferences, draft protection, cancellation and transfer deadlines still apply.

Keep the public `/extension-controls.json` file and its version-1 schema for older installed extensions. Its four empty lists leave their features enabled. Those versions continue polling until updated; merging or deploying the backend alone does not reduce their requests.
