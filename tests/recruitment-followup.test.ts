import { beforeEach, expect, it } from "vitest";
import { fakePush } from "./fake-push.js";
import { sendAttendanceReminders } from "../src/modules/notifications/attendance-reminders.js";
import { V1, api, hoursFromNow, makeApplication, makeRequest, notificationsOf, playerUser, prisma, resetDb, seedWorld, signedIn, type World } from "./helpers.js";

let world: World;
beforeEach(async () => {
  await resetDb();
  world = await seedWorld();
});
const call = (method: "post" | "get" | "put" | "patch", path: string, auth: Record<string, string>, body?: object) =>
  api()[method](`${V1}${path}`).set(auth).send(body);

it("matches opt-in tournament alerts by area and sport while keeping existing request alerts separate", async () => {
  const organiser = await signedIn("organiser@example.com");
  const both = await signedIn("both@example.com");
  const district = await signedIn("district@example.com");
  const wrongSport = await signedIn("wrong-sport@example.com");
  const paused = await signedIn("paused@example.com");
  const token = "tournament-alert-player-token";
  await prisma.deviceToken.create({ data: { userId: both.user.id, token, platform: "ANDROID" } });
  const place = { districtId: world.patuakhali.id, upazilaId: world.kalapara.id };
  const sportId = world.football.id;
  const alert = { name: "My football", tournamentsOnly: true, sportId, ...place };
  for (const account of [organiser, both]) {
    expect((await call("post", "/saved-searches", account.auth, alert)).status).toBe(201);
  }
  expect((await call("post", "/saved-searches", both.auth, { ...alert, name: "Overlapping district alert", upazilaId: null })).status).toBe(201);
  expect((await call("post", "/saved-searches", district.auth, { name: "Any tournament nearby", tournamentsOnly: true, districtId: world.patuakhali.id })).status).toBe(201);
  await call("post", "/saved-searches", wrongSport.auth, { ...alert, sportId: world.cricket.id });
  await call("post", "/saved-searches", wrongSport.auth, { ...alert, upazilaId: world.galachipa.id });
  const pause = await call("post", "/saved-searches", paused.auth, alert);
  await call("patch", `/saved-searches/${pause.body.data.id}`, paused.auth, { enabled: false });
  expect((await call("post", "/saved-searches", both.auth, { name: "No area", tournamentsOnly: true })).status).toBe(422);
  await call("post", "/saved-searches", both.auth, { name: "New player posts", sportId, ...place });
  const matchAlerts = await call("get", "/saved-searches", both.auth);
  expect(matchAlerts.body.data.map((a: { name: string }) => a.name)).toEqual(["New player posts"]);
  expect((await call("get", "/saved-searches?tournamentsOnly=true", both.auth)).body.data).toHaveLength(2);
  const startsAt = hoursFromNow(24).toISOString();
  const tournament = await call("post", "/tournaments", organiser.auth, { name: "Coastal football cup", sportId, ...place, startsAt, maxTeams: 4 });
  expect(tournament.status).toBe(201);
  const matching = await notificationsOf(both.user.id, "SAVED_TOURNAMENT_MATCH");
  expect(matching).toHaveLength(1);
  expect(fakePush.to(token)[0]).toMatchObject({
    channel: "games", data: { link: `/tournaments/${tournament.body.data.id}`, type: "SAVED_TOURNAMENT_MATCH" },
  });
  expect(matching[0]?.data).toMatchObject({ tournamentId: tournament.body.data.id });
  expect(await notificationsOf(district.user.id, "SAVED_TOURNAMENT_MATCH")).toHaveLength(1);
  for (const account of [wrongSport, organiser, paused]) {
    expect(await notificationsOf(account.user.id, "SAVED_TOURNAMENT_MATCH")).toHaveLength(0);
  }
  const opening = await call("post", "/requests", organiser.auth, { ...place, sportId, matchAt: startsAt, venueText: "School field" });
  expect(opening.status).toBe(201);
  expect(await notificationsOf(both.user.id, "SAVED_SEARCH_MATCH")).toHaveLength(1);
  expect(await notificationsOf(district.user.id, "SAVED_SEARCH_MATCH")).toHaveLength(0);
});

it("reminds accepted players once, lets them confirm, and asks again after a venue change", async () => {
  const captain = await signedIn("captain@example.com");
  const going = await playerUser(world, "going@example.com");
  const pending = await playerUser(world, "pending@example.com");
  const token = "attendance-reminder-player-token";
  await prisma.deviceToken.create({ data: { userId: going.user.id, token, platform: "ANDROID" } });
  const match = await makeRequest(world, captain.user.id, { matchAt: hoursFromNow(20) });
  const seat = await makeApplication(match.id, going.user.id, "ACCEPTED");
  await makeApplication(match.id, pending.user.id, "PENDING");
  const path = `/requests/${match.id}/attendance-confirmation`;
  const seen = { matchAt: match.matchAt.toISOString(), venueText: match.venueText };

  expect((await call("put", path, pending.auth, seen)).status).toBe(403);
  const runs = await Promise.all([sendAttendanceReminders(new Date()), sendAttendanceReminders(new Date())]);
  expect(runs.reduce((sum, count) => sum + count, 0)).toBe(1);
  expect(await notificationsOf(going.user.id, "ATTENDANCE_CONFIRMATION_REMINDER")).toHaveLength(1);
  expect(fakePush.to(token)[0]).toMatchObject({
    channel: "games", data: { link: `/request/${match.id}`, type: "ATTENDANCE_CONFIRMATION_REMINDER" },
  });
  expect(await notificationsOf(pending.user.id, "ATTENDANCE_CONFIRMATION_REMINDER")).toHaveLength(0);
  const confirm = await call("put", path, going.auth, seen);
  expect(confirm.status).toBe(200);
  expect((await call("put", path, going.auth, seen)).body.data).toEqual(confirm.body.data);
  const applicant = (await call("get", `/requests/${match.id}/applications`, captain.auth)).body.data.find((a: { id: string }) => a.id === seat.id);
  expect(applicant.attendanceConfirmedAt).toBe(confirm.body.data.attendanceConfirmedAt);
  const detail = await call("get", `/requests/${match.id}`, going.auth);
  expect(detail.body.data.myApplication.attendanceConfirmedAt).toBe(confirm.body.data.attendanceConfirmedAt);
  expect(await sendAttendanceReminders(new Date())).toBe(0);

  expect((await call("patch", `/requests/${match.id}`, captain.auth, { venueText: "East field" })).status).toBe(200);
  const stale = await call("put", path, going.auth, seen);
  expect(stale.body.error.code).toBe("ATTENDANCE_MATCH_CHANGED");
  expect(stale.status).toBe(409);
  expect((await prisma.application.findUnique({ where: { id: seat.id } }))?.attendanceConfirmedAt).toBeNull();
  expect(await sendAttendanceReminders(new Date())).toBe(1);
  expect((await call("put", path, going.auth, { ...seen, venueText: "East field" })).status).toBe(200);
  expect((await call("post", `/applications/${seat.id}/withdraw`, going.auth)).status).toBe(200);
  expect((await call("put", path, going.auth, { ...seen, venueText: "East field" })).status).toBe(403);
});

it("lists only previous attendees in positions the next match needs and removes a player once invited", async () => {
  const captain = await signedIn("captain@example.com");
  const outsider = await signedIn("outsider@example.com");
  const sportId = world.football.id;
  const make = (who: string, position = "ST") => playerUser(world, `${who}@example.com`, [{ sportId, positions: [position] }]);
  const eligible = await make("eligible");
  const blocked = await make("blocked");
  const noShow = await make("no-show");
  const goalkeeper = await make("keeper", "GK");
  const past = await makeRequest(world, captain.user.id, { matchAt: hoursFromNow(-24), status: "COMPLETED" });
  const next = await makeRequest(world, captain.user.id, { positionsNeeded: ["ST"] });
  for (const user of [eligible, blocked, noShow, goalkeeper]) {
    const appearance = await makeApplication(past.id, user.user.id, "ACCEPTED");
    await prisma.application.update({
      where: { id: appearance.id },
      data: { attendance: user == noShow ? "NO_SHOW" : "ATTENDED" },
    });
  }
  await prisma.contactControl.create({ data: { userId: blocked.user.id, targetUserId: captain.user.id, blocked: true } });
  const route = `/requests/${next.id}/previous-players`;
  expect((await call("get", route, outsider.auth)).status).toBe(403);
  const roster = await call("get", route, captain.auth);
  expect(roster.status).toBe(200);
  expect(roster.body.data.map((player: { id: string }) => player.id)).toEqual([eligible.profileId]);
  expect((await call("post", "/invites/matches", captain.auth, { requestId: next.id, profileId: eligible.profileId, position: "ST" })).status).toBe(201);
  expect((await call("get", route, captain.auth)).body.data).toHaveLength(0);
});

it("offers available substitutes only to the organiser and supports ordinary match check-in", async () => {
  const captain = await signedIn("captain-sub@example.com");
  const player = await playerUser(world, "available-sub@example.com", [{ sportId: world.football.id, positions: ["GK"] }]);
  const other = await playerUser(world, "busy-sub@example.com", [{ sportId: world.football.id, positions: ["GK"] }]);
  const match = await makeRequest(world, captain.user.id, { matchAt: hoursFromNow(0.25) });
  await prisma.playerAvailability.create({ data: {
    profileId: player.profileId, sportId: world.football.id, startsAt: hoursFromNow(-1), endsAt: hoursFromNow(2),
  } });
  const candidates = `/requests/${match.id}/replacement-players`;
  expect((await call("get", candidates, other.auth)).status).toBe(403);
  expect((await call("get", candidates, captain.auth)).body.data.map((p: { id: string }) => p.id)).toEqual([player.profileId]);

  await makeApplication(match.id, player.user.id, "ACCEPTED");
  expect((await call("get", candidates, captain.auth)).body.data).toEqual([]);
  const roster = `/requests/${match.id}/weekly-roster`;
  const issued = await call("post", `${roster}/code`, captain.auth);
  expect(issued.status).toBe(200);
  expect(issued.body.data.code).toMatch(/^\d{8}$/);
  const code = issued.body.data.code;
  expect((await call("post", `${roster}/check-in`, other.auth, { code })).status).toBe(403);
  expect((await call("post", `${roster}/check-in`, player.auth, { code })).body.data.attendance).toBe("ATTENDED");
});
