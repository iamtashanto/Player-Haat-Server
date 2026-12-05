# Dashboard staff access

Apply the database migration before starting the updated server.

Existing dashboard admins are Owners. An Owner can grant or revoke dashboard access from **Staff access**. Use an active PlayerHaat account with a verified email and an existing password. The account uses the admin dashboard while assigned and returns to its previous app role when access is revoked.

- Admin can use the supported delegated sections.
- Moderator can view and moderate the sport, match and report queues.
- Custom can use the permissions selected by the Owner. Select the related read permission when granting an action the dashboard exposes from that view.

Role changes require a new sign-in and appear in the audit log. Production and delegated staff always require 2FA. In an environment where 2FA policy is optional, an Owner can disable it in **My account** by confirming the password and a current authenticator code.
