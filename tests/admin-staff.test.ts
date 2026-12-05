import { beforeEach, expect, it } from "vitest";
import { codeAt, currentStep } from "../src/lib/totp.js";
import { env } from "../src/config/env.js";
import { V1, adminUser, api, bearer, prisma, registerAs, resetDb } from "./helpers.js";

beforeEach(async () => resetDb());
const email = "delegated@example.com";
const password = "Passw0rd1";

it("only lets owners delegate, checks permissions on both routers, and invalidates old sessions", async () => {
  const owner = await adminUser();
  const user = await registerAs("PLAYER", email);
  await prisma.user.update({ where: { id: user.user.id }, data: { emailVerifiedAt: new Date() } });
  const grant = (permissions: string[]) => api().put(`${V1}/admin/staff`).set(owner.auth).send({ email, access: { role: "CUSTOM", permissions } });
  expect((await grant(["requests.view"])).status).toBe(200);
  expect((await api().get(`${V1}/admin/me`).set(user.auth)).status).toBe(401);
  // Even if a pre-grant refresh token escaped bulk revocation, it cannot mint a staff session.
  await prisma.refreshToken.updateMany({ where: { userId: user.user.id }, data: { revokedAt: null } });
  expect((await api().post(`${V1}/admin/auth/refresh`).send({ refreshToken: user.refreshToken })).status).toBe(401);
  const signIn = await api().post(`${V1}/admin/auth/login`).send({ email, password });
  expect(signIn.body.data.status).toBe("TOTP_SETUP_REQUIRED");
  const { challengeToken } = signIn.body.data;
  const setup = await api().post(`${V1}/admin/auth/2fa/setup`).send({ challengeToken });
  const enable = await api().post(`${V1}/admin/auth/2fa/enable`).send({ challengeToken, code: codeAt(setup.body.data.secret, currentStep()) });
  expect(enable.status).toBe(200);
  const auth = bearer(enable.body.data.accessToken);
  expect((await api().get(`${V1}/admin/requests`).set(auth)).status).toBe(200);
  expect((await api().get(`${V1}/admin/payments`).set(auth)).status).toBe(403);
  expect((await api().post(`${V1}/admin/requests/example/cancel`).set(auth)).status).toBe(403);
  expect((await api().get(`${V1}/admin/staff`).set(auth)).status).toBe(403);
  expect((await api().get(`${V1}/admin/me/2fa`).set(auth)).body.data).toEqual({ enabled: true, required: true });
  expect((await grant(["traffic.view"])).status).toBe(200);
  expect((await api().get(`${V1}/admin/me`).set(auth)).status).toBe(401);
  expect((await api().delete(`${V1}/admin/staff`).set(owner.auth).send({ email })).status).toBe(200);
  expect((await prisma.user.findUniqueOrThrow({ where: { id: user.user.id } })).role).toBe("PLAYER");
  expect(await prisma.adminAction.count({ where: { targetId: user.user.id } })).toBe(3);
});

it("lets an owner enroll with their password and turn off 2FA only when policy permits it", async () => {
  const owner = await adminUser();
  const begin = await api().post(`${V1}/admin/me/2fa/setup`).set(owner.auth).send({ password });
  expect(begin.status).toBe(200);
  const { challengeToken } = begin.body.data;
  const setup = await api().post(`${V1}/admin/auth/2fa/setup`).send({ challengeToken });
  const step = currentStep();
  const enable = await api().post(`${V1}/admin/auth/2fa/enable`).send({ challengeToken, code: codeAt(setup.body.data.secret, step) });
  expect(enable.status).toBe(200);
  const auth = bearer(enable.body.data.accessToken);
  const disable = () => api().post(`${V1}/admin/me/2fa/disable`).set(auth).send({ password, code: codeAt(setup.body.data.secret, step + 1) });
  const priorPolicy = env.ADMIN_REQUIRE_2FA;
  try {
    env.ADMIN_REQUIRE_2FA = true;
    expect((await disable()).status).toBe(403);
    env.ADMIN_REQUIRE_2FA = false;
    expect((await disable()).status).toBe(200);
    expect((await api().get(`${V1}/admin/me/2fa`).set(auth)).body.data).toEqual({ enabled: false, required: false });
  } finally {
    env.ADMIN_REQUIRE_2FA = priorPolicy;
  }
});
