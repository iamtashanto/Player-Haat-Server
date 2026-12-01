import { beforeEach, describe, expect, it } from "vitest";
import {
  V1, api, hoursFromNow, makeApplication, makeRequest, notificationsOf, playerUser, prisma, recruiterUser, requestBody,
  resetDb, seedWorld, signedIn, type World,
} from "./helpers.js";

type Auth = Record<string, string>;
let w: World;
beforeEach(async () => {
  await resetDb();
  w = await seedWorld();
});

function call(method: "get" | "post" | "put" | "patch" | "delete", path: string, auth: Auth, body?: object) {
  const req = api()[method](V1 + path).set(auth);
  return body === undefined ? req : req.send(body);
}

describe("saved game alerts", () => {
  it("matches Dhaka weekday and overnight time, deduplicates alerts, and honours pause and ownership", async () => {
    const org = await signedIn("org@example.com");
    const player = await playerUser(w, "p@example.com", [{ sportId: w.football.id, positions: ["GK"] }]);
    const tomorrow = new Date(hoursFromNow(48).toISOString().slice(0, 10) + "T18:30:00Z");
    const localWeekday = new Date(tomorrow.getTime() + 6 * 3_600_000).getUTCDay();
    const criteria = {
      name: "Evening football", sportId: w.football.id, districtId: w.patuakhali.id, position: "GK",
      isPaid: false, weekday: (localWeekday + 6) % 7, startMinute: 23 * 60, endMinute: 60,
    };
    const first = await call("post", "/saved-searches", player.auth, criteria);
    const second = await call("post", "/saved-searches", player.auth, { ...criteria, name: "Another alert" });
    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    const path = `/saved-searches/${first.body.data.id}`;
    expect((await call("patch", path, org.auth, { enabled: false })).status).toBe(404);
    expect((await call("delete", path, org.auth)).status).toBe(404);
    expect((await call("get", "/saved-searches", org.auth)).body.data).toEqual([]);

    const game = await call("post", "/requests", org.auth, requestBody(w, { matchAt: tomorrow.toISOString(), positionsNeeded: ["GK"] }));
    expect(game.status).toBe(201);
    expect(await notificationsOf(player.user.id, "SAVED_SEARCH_MATCH")).toMatchObject([{ data: { requestId: game.body.data.id } }]);
    expect(await notificationsOf(player.user.id, "NEW_MATCHING_REQUEST")).toHaveLength(0);

    const mismatch = await call("post", "/requests", org.auth, requestBody(w, { matchAt: tomorrow.toISOString(), positionsNeeded: ["ST"] }));
    expect(mismatch.status).toBe(201);
    expect((await notificationsOf(player.user.id, "SAVED_SEARCH_MATCH"))).toHaveLength(1);

    expect((await call("patch", path, player.auth, { enabled: false })).body.data.enabled).toBe(false);
    expect((await call("delete", `/saved-searches/${second.body.data.id}`, player.auth)).status).toBe(200);
    expect((await call("post", "/requests", org.auth, requestBody(w, { matchAt: tomorrow.toISOString(), positionsNeeded: ["GK"] }))).status).toBe(201);
    expect(await notificationsOf(player.user.id, "SAVED_SEARCH_MATCH")).toHaveLength(1);
  });
  it("replaces alert criteria without resuming a paused alert and matches the updated ground fee preference", async () => {
    const org = await signedIn("org@example.com");
    const player = await playerUser(w, "alerts@example.com");
    const first = await call("post", "/saved-searches", player.auth, { name: "Original", districtId: w.dhaka.id });
    const path = `/saved-searches/${first.body.data.id}`;
    await call("patch", path, player.auth, { enabled: false });
    const criteria = { name: "New alert", districtId: w.patuakhali.id, upazilaId: w.kalapara.id, hasGroundFee: false };
    expect((await call("put", path, org.auth, criteria)).status).toBe(404);
    expect((await call("put", path, player.auth, criteria)).body.data).toMatchObject({ ...criteria, enabled: false });
    expect((await call("get", "/saved-searches", player.auth)).body.data[0]).toMatchObject({
      district: { id: w.patuakhali.id }, upazila: { id: w.kalapara.id },
    });
    await call("patch", path, player.auth, { enabled: true });
    const charged = await call("post", "/requests", org.auth, requestBody(w, { groundFee: 600 }));
    const free = await call("post", "/requests", org.auth, requestBody(w));
    expect([charged.status, free.status]).toEqual([201, 201]);
    expect(await notificationsOf(player.user.id, "SAVED_SEARCH_MATCH")).toMatchObject([{ data: { requestId: free.body.data.id } }]);
  });

});

describe("weekly roster and check-in", () => {
  it("keeps responses separate from booking a spot and marks attendance only with a valid organiser code", async () => {
    const org = await signedIn("org@example.com");
    const regular = await playerUser(w, "regular@example.com");
    const player = await playerUser(w, "accepted@example.com");
    const stranger = await playerUser(w, "stranger@example.com");
    const game = await makeRequest(w, org.user.id);
    const series = await call("post", `/series/from-request/${game.id}`, org.auth, { title: "Weekly football" });
    expect(series.status).toBe(201);
    await call("post", `/series/${series.body.data.id}/regulars`, regular.auth);
    await makeApplication(game.id, player.user.id, "ACCEPTED");
    const path = `/requests/${game.id}/weekly-roster`;
    expect((await call("put", path + "/rsvp", stranger.auth, { status: "GOING" })).status).toBe(403);
    expect((await call("put", path + "/rsvp", player.auth, { status: "MAYBE" })).body.data.rsvp).toBe("MAYBE");
    expect((await call("put", path + "/rsvp", regular.auth, { status: "GOING" })).body.data.rsvp).toBe("GOING");
    expect((await call("get", path, regular.auth)).body.data.players).toEqual([]);
    expect((await call("get", path, org.auth)).body.data.players).toMatchObject([
      { id: player.user.id, rsvp: "MAYBE", accepted: true },
      { id: regular.user.id, rsvp: "GOING", accepted: false },
    ]);
    expect(await prisma.application.count({ where: { requestId: game.id } })).toBe(1);
    expect((await call("post", path + "/code", org.auth)).status).toBe(409);
    await prisma.playerRequest.update({ where: { id: game.id }, data: { matchAt: new Date(Date.now() - 60_000) } });
    expect((await call("put", path + "/rsvp", player.auth, { status: "GOING" })).status).toBe(409);
    expect((await call("post", path + "/code", player.auth)).status).toBe(403);
    const issued = await call("post", path + "/code", org.auth);
    expect(issued.body.data.code).toMatch(/^\d{8}$/);
    const rotated = await call("post", path + "/code", org.auth);
    expect(rotated.body.data.code).not.toBe(issued.body.data.code);
    expect((await call("post", path + "/check-in", player.auth, { code: issued.body.data.code })).status).toBe(422);
    const code = rotated.body.data.code as string;
    expect((await call("get", path, player.auth)).body.data).toMatchObject({ code: null, canCheckIn: true });
    expect((await call("post", path + "/check-in", regular.auth, { code })).status).toBe(403);
    expect((await call("post", path + "/check-in", player.auth, { code: code === "00000000" ? "00000001" : "00000000" })).status).toBe(422);
    const checked = await call("post", path + "/check-in", player.auth, { code });
    expect(checked.body.data).toMatchObject({ attendance: "ATTENDED", canCheckIn: false });
    expect((await call("post", path + "/check-in", player.auth, { code })).body.data.attendance).toBe("ATTENDED");
    expect((await call("get", path, org.auth)).body.data.players[0].attendance).toBe("ATTENDED");
  });
});

describe("contact controls", () => {
  it("mutes notifications while retaining delivery, blocks chat both ways and hides already shared in-app contact", async () => {
    const player = await playerUser(w, "p@example.com", [{ sportId: w.football.id }]);
    const recruiter = await recruiterUser(w);
    const invite = await call("post", "/invites", recruiter.auth, { profileId: player.profileId });
    expect(invite.status).toBe(201);
    expect((await call("post", `/invites/${invite.body.data.id}/accept`, player.auth)).status).toBe(200);
    expect((await call("get", "/invites/received", player.auth)).body.data[0]).toHaveProperty("contact");

    const opened = await call("post", "/conversations", recruiter.auth, { profileId: player.profileId });
    expect(opened.status).toBe(200);
    const path = `/conversations/${opened.body.data.id}`;
    const outsider = await signedIn("outsider@example.com");
    expect((await call("patch", path + "/controls", outsider.auth, { muted: true })).status).toBe(404);
    expect((await call("patch", path + "/controls", player.auth, { muted: true })).body.data.mutedByMe).toBe(true);
    expect((await call("post", path + "/messages", recruiter.auth, { body: "Hello" })).status).toBe(201);
    expect((await call("get", path + "/messages", player.auth)).body.data[0].body).toBe("Hello");
    expect(await notificationsOf(player.user.id, "NEW_MESSAGE")).toHaveLength(0);

    const control = `/contact-controls/${player.profileId}`;
    expect((await call("patch", control, recruiter.auth, { type: "player", blocked: true })).body.data.blocked).toBe(true);
    expect((await call("get", path, player.auth)).body.data).toMatchObject({ blockedByMe: false, canSend: false });
    for (const caller of [player, recruiter]) {
      expect((await call("post", path + "/messages", caller.auth, { body: "Blocked" })).status).toBe(403);
    }
    expect((await call("get", "/invites/received", player.auth)).body.data[0]).not.toHaveProperty("contact");
    expect((await call("get", "/invites/sent", recruiter.auth)).body.data[0]).not.toHaveProperty("contact");
    expect((await call("post", "/invites", recruiter.auth, { profileId: player.profileId })).status).toBe(403);
    expect((await call("post", `/players/${player.profileId}/contact`, recruiter.auth)).status).toBe(403);
    const mine = await call("get", "/contact-controls", recruiter.auth);
    expect(mine.body.data).toMatchObject([{ targetUserId: player.user.id, blocked: true }]);
    expect((await call("patch", `/contact-controls/${player.user.id}`, recruiter.auth, { type: "user", blocked: false })).body.data.blocked).toBe(false);
    expect((await call("post", path + "/messages", recruiter.auth, { body: "Unblocked" })).status).toBe(201);
  });
});
