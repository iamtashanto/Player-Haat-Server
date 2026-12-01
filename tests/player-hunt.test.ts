import { beforeEach, describe, expect, it } from "vitest";
import { V1, api, hoursFromNow, makeRequest, notificationsOf, playerUser, prisma, resetDb, seedWorld, signedIn, withPhone, type World } from "./helpers.js";

type Auth = Record<string, string>;
let world: World;
beforeEach(async () => {
  await resetDb();
  world = await seedWorld();
});

const call = (method: "get" | "post" | "patch" | "delete", path: string, auth: Auth, body: object = {}, query: object = {}) =>
  api()[method](`${V1}${path}`).set(auth).query(query).send(body);
const invite = (auth: Auth, requestId: string, profileId: string, terms: object = {}) =>
  call("post", "/invites/matches", auth, { requestId, profileId, position: "ST", ...terms });
const acceptInvite = (auth: Auth, id: string) => call("post", `/invites/inbox/${id}/accept`, auth);

describe("player hunt", () => {
  it("lets a player captain send an offer, promotes an existing applicant, and releases the spot on withdrawal", async () => {
    const captain = await playerUser(world, "captain@example.com");
    const player = await playerUser(world, "forward@example.com", [{ sportId: world.football.id, positions: ["ST"] }]);
    const outsider = await signedIn("outsider@example.com");
    await withPhone(captain.user.id, "+8801712345670");
    const match = await makeRequest(world, captain.user.id, { positionsNeeded: ["ST"], playersNeeded: 1, isPaid: true, budgetMin: 500, budgetMax: 1000 });
    const applied = await call("post", `/requests/${match.id}/applications`, player.auth, { proposedRate: 700 });
    expect(applied.status).toBe(201);
    expect((await invite(outsider.auth, match.id, player.profileId, { offeredRate: 800 })).status).toBe(422);
    expect((await invite(captain.auth, match.id, player.profileId, { offeredRate: 100 })).status).toBe(422);
    expect((await invite(captain.auth, match.id, player.profileId, { offeredRate: 800, position: "GK" })).status).toBe(422);
    const sent = await invite(captain.auth, match.id, player.profileId, { offeredRate: 800 });
    expect(sent.status).toBe(201);
    expect(sent.body.data).toMatchObject({ rosterInvite: true, status: "PENDING", position: "ST", offeredRate: 800, request: { id: match.id, venueText: match.venueText } });
    expect(sent.body.data.contact).toBeUndefined();
    expect((await invite(captain.auth, match.id, player.profileId, { offeredRate: 800 })).status).toBe(409);
    const id = sent.body.data.id as string;
    expect((await acceptInvite(outsider.auth, id)).status).toBe(404);
    const moved = await call("patch", `/requests/${match.id}`, captain.auth, { venueText: "School ground" });
    expect(moved.status).toBe(200);
    const stale = await call("post", `/invites/inbox/${id}/accept`, player.auth, { matchAt: match.matchAt.toISOString(), venueText: match.venueText });
    expect(stale.status).toBe(409);
    expect(stale.body.error.code).toBe("INVITE_MATCH_CHANGED");
    expect(await prisma.application.findUnique({ where: { id: applied.body.data.id } })).toMatchObject({ status: "PENDING" });
    const accept = () => call("post", `/invites/inbox/${id}/accept`, player.auth, { matchAt: match.matchAt.toISOString(), venueText: "School ground" });
    const results = await Promise.all([accept(), accept()]);
    for (const result of results) {
      expect(result.status).toBe(200);
      expect(result.body.data).toMatchObject({ status: "ACCEPTED", confirmedSpot: true, contact: { phone: "+8801712345670" } });
    }
    expect(await notificationsOf(captain.user.id, "INVITE_ACCEPTED")).toHaveLength(1);
    expect(await prisma.playerRequest.findUnique({ where: { id: match.id } })).toMatchObject({ status: "FILLED", playersAccepted: 1 });
    const roster = await call("get", `/requests/${match.id}/applications`, captain.auth);
    expect(roster.body.data).toEqual([expect.objectContaining({ id: applied.body.data.id, status: "ACCEPTED", proposedRate: 800, invitedPosition: "ST" })]);
    expect((await call("get", `/games/${match.id}/chat`, player.auth)).status).toBe(200);
    expect((await call("post", `/applications/${applied.body.data.id}/withdraw`, player.auth)).status).toBe(200);
    const inbox = await call("get", "/invites/inbox/sent", captain.auth);
    expect(inbox.body.data[0]).toMatchObject({ id, confirmedSpot: false });
    expect(inbox.body.data[0].contact).toBeUndefined();
    expect(await prisma.playerRequest.findUnique({ where: { id: match.id } })).toMatchObject({ status: "OPEN", playersAccepted: 0 });
  });

  it("allows two match-specific invitations but seats just one player in the last slot", async () => {
    const captain = await signedIn("captain@example.com");
    const first = await playerUser(world, "one@example.com", [{ sportId: world.football.id, positions: ["ST"] }]);
    const second = await playerUser(world, "two@example.com", [{ sportId: world.football.id, positions: ["ST"] }]);
    const match = await makeRequest(world, captain.user.id, { playersNeeded: 1 });
    const next = await makeRequest(world, captain.user.id, { playersNeeded: 1 });
    const a = await invite(captain.auth, match.id, first.profileId);
    const b = await invite(captain.auth, match.id, second.profileId);
    expect(a.status).toBe(201);
    expect(b.status).toBe(201);
    expect((await invite(captain.auth, next.id, first.profileId)).status).toBe(201);
    const answers = await Promise.all([acceptInvite(first.auth, a.body.data.id), acceptInvite(second.auth, b.body.data.id)]);
    expect(answers.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(answers.find((r) => r.status === 409)?.body.error.code).toBe("REQUEST_NOT_OPEN");
    expect(await prisma.application.count({ where: { requestId: match.id, status: "ACCEPTED" } })).toBe(1);
  });

  it("ranks by time explicitly declared for the same sport, usual slot, then unknown across pages", async () => {
    const viewer = await signedIn("viewer@example.com");
    const date = hoursFromNow(36);
    date.setUTCHours(11, 0, 0, 0); // 17:00 Dhaka
    const at = date.toISOString();
    const weekday = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"][date.getUTCDay()]!;
    const sportId = world.football.id;
    const declared = await playerUser(world, "declared@example.com", [{ sportId, positions: ["ST"] }]);
    const usual = await playerUser(world, "usual@example.com", [{ sportId, positions: ["ST"], availability: { [weekday]: ["evening"] } }]);
    const unknown = await playerUser(world, "unknown@example.com", [{ sportId, positions: ["ST"] }, { sportId: world.cricket.id, positions: ["BATTER"] }]);
    const window = { startsAt: new Date(date.getTime() - 3600000).toISOString(), endsAt: new Date(date.getTime() + 3600000).toISOString() };
    const saved = await call("post", "/players/me/availability/windows", declared.auth, { ...window, sportId });
    expect(saved.status).toBe(201);
    expect((await call("post", "/players/me/availability/windows", unknown.auth, { ...window, sportId: world.cricket.id })).status).toBe(201);
    expect((await call("delete", `/players/me/availability/windows/${saved.body.data.id}`, unknown.auth)).body.data.removed).toBe(false);
    const query = { matchAt: at, sportId, position: "ST", nearDistrictId: world.patuakhali.id, limit: 1, sort: "fit" };
    const a = await call("get", "/players", viewer.auth, {}, query);
    expect(a.status).toBe(200);
    expect(a.body.data).toEqual([expect.objectContaining({ id: declared.profileId, matchAvailability: "DECLARED" })]);
    const b = await call("get", "/players", viewer.auth, {}, { ...query, cursor: a.body.meta.nextCursor });
    expect(b.body.data).toEqual([expect.objectContaining({ id: usual.profileId, matchAvailability: "USUAL" })]);
    const c = await call("get", "/players", viewer.auth, {}, { ...query, cursor: b.body.meta.nextCursor });
    expect(c.body.data).toEqual([expect.objectContaining({ id: unknown.profileId, matchAvailability: "UNKNOWN" })]);
    expect(c.body.meta.nextCursor).toBe(null);
    expect((await call("delete", `/players/me/availability/windows/${saved.body.data.id}`, declared.auth)).body.data.removed).toBe(true);
    expect((await call("get", "/players", viewer.auth, {}, query)).body.data[0].id).toBe(usual.profileId);
  });

  it("finds a local tournament and lets a solo player apply to a registered team's opening", async () => {
    const organiser = await signedIn("organiser@example.com");
    const captain = await signedIn("captain@example.com");
    const player = await playerUser(world, "looking@example.com", [{ sportId: world.cricket.id, positions: ["BOWLER"] }]);
    const location = { districtId: world.patuakhali.id, upazilaId: world.kalapara.id };
    const sportId = world.cricket.id;
    const startsAt = hoursFromNow(96).toISOString();
    const tournament = await call("post", "/tournaments", organiser.auth, { ...location, sportId, startsAt, name: "Coastal Cricket Cup", maxTeams: 4 });
    expect(tournament.status).toBe(201);
    const tournamentId = tournament.body.data.id as string;
    const list = await call("get", "/tournaments", player.auth, {}, { ...location, sportId, q: "coastal", status: "REGISTRATION", upcoming: true });
    expect(list.body.data).toEqual([expect.objectContaining({ id: tournamentId })]);
    expect((await call("get", "/tournaments", player.auth, {}, { q: "coastal", districtId: world.dhaka.id })).body.data).toHaveLength(0);

    const team = await prisma.team.create({ data: { ...location, sportId, captainId: captain.user.id, name: "Coastal XI" } });
    const opening = { ...location, sportId, matchAt: startsAt, venueText: "School ground", tournamentId, teamId: team.id, positionsNeeded: ["BOWLER"] };
    expect((await call("post", "/requests", captain.auth, opening)).status).toBe(422);
    expect((await call("post", `/tournaments/${tournamentId}/teams`, captain.auth, { teamId: team.id })).status).toBe(200);
    const created = await call("post", "/requests", captain.auth, opening);
    expect(created.status).toBe(201);
    const found = await call("get", "/requests", player.auth, {}, { tournamentId });
    expect(found.body.data).toEqual([expect.objectContaining({ id: created.body.data.id, tournament: { id: tournamentId, name: "Coastal Cricket Cup" } })]);
    expect((await call("post", `/requests/${created.body.data.id}/applications`, player.auth)).status).toBe(201);
    expect((await call("delete", `/tournaments/${tournamentId}/teams/${team.id}`, captain.auth)).status).toBe(200);
    expect((await call("get", "/requests", player.auth, {}, { tournamentId })).body.data).toHaveLength(0);
    expect((await call("get", `/requests/${created.body.data.id}`, player.auth)).body.data.status).toBe("CANCELLED");
    expect(await notificationsOf(player.user.id, "REQUEST_CANCELLED")).toHaveLength(1);
  });
});
