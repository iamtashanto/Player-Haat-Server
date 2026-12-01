import { Router } from "express";
import { requireAppUser } from "./middlewares/auth.js";
import { createApiLimits } from "./middlewares/rate-limit.js";
import { adminAuthRoutes } from "./modules/admin/admin-auth.routes.js";
import { adminExtraRoutes } from "./modules/admin/admin-extra.routes.js";
import { adminRoutes } from "./modules/admin/admin.routes.js";
import { billingRoutes } from "./modules/billing/billing.routes.js";
import { verificationRoutes } from "./modules/verification/verification.routes.js";
import { gamesRoutes } from "./modules/games/games.routes.js";
import { contactControlsRoutes } from "./modules/contact/contact-controls.routes.js";
import { chatRoutes } from "./modules/chat/chat.routes.js";
import { invitesRoutes } from "./modules/invites/invites.routes.js";
import { dashboardRoutes } from "./modules/dashboard/dashboard.routes.js";
import { telemetryRoutes } from "./modules/telemetry/telemetry.routes.js";
import { shortlistRoutes } from "./modules/shortlist/shortlist.routes.js";
import { tournamentsRoutes } from "./modules/tournaments/tournaments.routes.js";
import { challengesRoutes } from "./modules/competition/challenges.routes.js";
import { weeklyRosterRoutes } from "./modules/series/weekly-roster.js";
import { seriesRoutes } from "./modules/series/series.routes.js";
import { teamsRoutes } from "./modules/teams/teams.routes.js";
import { appConfigRoutes } from "./modules/app-config/app-config.routes.js";
import { applicationsRoutes, requestApplicationsRoutes } from "./modules/applications/applications.routes.js";
import { authRoutes } from "./modules/auth/auth.routes.js";
import { locationsRoutes } from "./modules/locations/locations.routes.js";
import { mediaRoutes } from "./modules/media/media.routes.js";
import { notificationsRoutes } from "./modules/notifications/notifications.routes.js";
import { publicRoutes } from "./modules/public/public.routes.js";
import { playersRoutes } from "./modules/players/players.routes.js";
import { recruiterTypesRoutes } from "./modules/recruiters/recruiter-types.routes.js";
import { recruitersRoutes } from "./modules/recruiters/recruiters.routes.js";
import { playerRatingsRoutes, ratingsRoutes, requestRatingsRoutes } from "./modules/ratings/ratings.routes.js";
import { reportsRoutes } from "./modules/reports/reports.routes.js";
import { savedSearchRoutes } from "./modules/requests/saved-searches.js";
import { requestsRoutes } from "./modules/requests/requests.routes.js";
import { sportsRoutes } from "./modules/sports/sports.routes.js";
import { usersRoutes } from "./modules/users/users.routes.js";

/** Mounted at /api/v1. Each phase adds its module router here. */
export const apiRouter = Router();

// Blanket limits first: per-IP for everyone, per-user for signed-in callers. Routers add tighter ones.
apiRouter.use(createApiLimits());


// Public / identity-level: auth (sign-in, token refresh, password) and read-only reference data.
apiRouter.use("/auth", authRoutes);
apiRouter.use("/locations", locationsRoutes);
apiRouter.use("/sports", sportsRoutes);
apiRouter.use("/recruiter-types", recruiterTypesRoutes);
apiRouter.use("/app-config", appConfigRoutes);
apiRouter.use("/public", publicRoutes);
apiRouter.use("/telemetry", telemetryRoutes);

// The mobile app's API. Mounted behind the role guard so a new router can't be exposed to admins by
// forgetting it; routers add stricter guards (player-only, recruiter-only) where a feature needs one.
apiRouter.use("/users", requireAppUser, usersRoutes);
apiRouter.use("/players/:id/ratings", requireAppUser, playerRatingsRoutes);
apiRouter.use("/players", requireAppUser, playersRoutes);
apiRouter.use("/recruiters", requireAppUser, recruitersRoutes);
apiRouter.use("/media", requireAppUser, mediaRoutes);
apiRouter.use("/requests/:requestId/applications", requireAppUser, requestApplicationsRoutes);
apiRouter.use("/requests/:requestId/ratings", requireAppUser, requestRatingsRoutes);
apiRouter.use("/saved-searches", requireAppUser, savedSearchRoutes);
apiRouter.use("/requests", requireAppUser, requestsRoutes, weeklyRosterRoutes);
apiRouter.use("/applications", requireAppUser, applicationsRoutes);
apiRouter.use("/notifications", requireAppUser, notificationsRoutes);
apiRouter.use("/ratings", requireAppUser, ratingsRoutes);
apiRouter.use("/reports", requireAppUser, reportsRoutes);
apiRouter.use("/billing", requireAppUser, billingRoutes);
apiRouter.use("/invites", requireAppUser, invitesRoutes);
apiRouter.use("/shortlist", requireAppUser, shortlistRoutes);
apiRouter.use("/dashboard", requireAppUser, dashboardRoutes);
apiRouter.use("/contact-controls", requireAppUser, contactControlsRoutes);
apiRouter.use("/conversations", requireAppUser, chatRoutes);
apiRouter.use("/games", requireAppUser, gamesRoutes);
apiRouter.use("/verification", requireAppUser, verificationRoutes);
apiRouter.use("/teams", requireAppUser, teamsRoutes);
apiRouter.use("/series", requireAppUser, seriesRoutes);
apiRouter.use("/challenges", requireAppUser, challengesRoutes);
apiRouter.use("/tournaments", requireAppUser, tournamentsRoutes);

// The dashboard's API: ADMIN only (its own login lives inside this router).
apiRouter.use("/admin", adminAuthRoutes); // two-factor steps of the admin sign-in (the challenge token is the credential)
apiRouter.use("/admin", adminRoutes);
apiRouter.use("/admin", adminExtraRoutes); // verification, payments, credits, chat reports (same ADMIN-only guard)
