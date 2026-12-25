// Phase 1 security verification. Re-runnable against a LOCAL scratch API + database only.
//
//   DATABASE_URL=postgresql://...@127.0.0.1:54329/... VERIFY_BASE_URL=http://127.0.0.1:5798/api \
//     node scripts/verify-phase1.js
//
// Creates its own uniquely-suffixed fixtures, prints PASS/FAIL per check, then deletes the fixtures.
// Refuses to run against anything that is not localhost or when NODE_ENV=production.
import "dotenv/config";
import { prisma } from "../src/db.js";
import { createAccessToken, createRefreshToken, refreshTokenHash } from "../src/middleware.js";

const BASE = (process.env.VERIFY_BASE_URL || "http://127.0.0.1:5000/api").replace(/\/$/, "");
const LOCAL = /^(localhost|127\.0\.0\.1|\[::1\])$/;

function assertLocal() {
  if (process.env.NODE_ENV === "production") throw new Error("Refusing to run with NODE_ENV=production.");
  const api = new URL(BASE);
  const db = new URL(process.env.DATABASE_URL || "postgresql://invalid");
  if (!LOCAL.test(api.hostname)) throw new Error(`Refusing: VERIFY_BASE_URL host ${api.hostname} is not local.`);
  if (!LOCAL.test(db.hostname)) throw new Error(`Refusing: DATABASE_URL host ${db.hostname} is not local.`);
}

const results = [];
function check(item, label, ok, detail = "") {
  results.push({ item, label, ok: Boolean(ok) });
  console.log(`${ok ? "PASS" : "FAIL"}  [${item}] ${label}${detail ? `  (${detail})` : ""}`);
}

async function call(method, path, { token, body, cookie } = {}) {
  const headers = { "Content-Type": "application/json" };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (cookie) headers.Cookie = cookie;
  const res = await fetch(`${BASE}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, text, json, setCookies: res.headers.getSetCookie?.() || [] };
}

const SECRET_FIELD = /"(password|refreshTokenHash|passwordResetTokenHash|passwordResetExpiresAt)"\s*:/;

async function main() {
  assertLocal();
  const tag = `p1v${Date.now()}`;
  const marker = { video: `https://example.invalid/${tag}/video.mp4`, notes: `https://example.invalid/${tag}/notes.pdf`, smtp: `smtp-${tag}` };
  const created = { users: [], courses: [], programmes: [], settingCreated: false };

  const mkUser = async (role, status, extra = {}) => {
    const user = await prisma.user.create({ data: { name: `${role} ${tag}`, email: `${role.toLowerCase()}-${created.users.length}-${tag}@verify.invalid`, password: "not-a-real-hash", role, status, ...extra } });
    created.users.push(user.id);
    return user;
  };

  try {
    // ---- fixtures ----
    const admin = await mkUser("SUPER_ADMIN", "ACTIVE");
    const lecA = await mkUser("LECTURER", "ACTIVE");
    const lecB = await mkUser("LECTURER", "ACTIVE");
    const student = await mkUser("STUDENT", "ACTIVE");
    const applicant = await mkUser("STUDENT", "PENDING_PAYMENT");
    const locked = await mkUser("STUDENT", "ACTIVE", { failedLoginAttempts: 5, lockedUntil: new Date(Date.now() + 30 * 60 * 1000) });

    const programme = await prisma.programme.create({ data: { title: `Programme ${tag}`, level: "Diploma", description: "verify" } });
    created.programmes.push(programme.id);
    const courseA = await prisma.course.create({ data: { title: `Course A ${tag}`, level: "Diploma", description: "verify", programmeId: programme.id } });
    const courseB = await prisma.course.create({ data: { title: `Course B ${tag}`, level: "Diploma", description: "verify" } });
    created.courses.push(courseA.id, courseB.id);
    await prisma.courseLecturerAccess.create({ data: { courseId: courseA.id, lecturerId: lecA.id, grantedById: admin.id } });
    await prisma.courseLecturerAccess.create({ data: { courseId: courseB.id, lecturerId: lecB.id, grantedById: admin.id } });

    const moduleA = await prisma.courseModule.create({ data: { courseId: courseA.id, title: "Module 1" } });
    const lessonA = await prisma.lesson.create({ data: { courseId: courseA.id, moduleId: moduleA.id, title: "Lesson 1", videoUrl: marker.video, notesUrl: marker.notes } });
    const quiz = await prisma.quiz.create({ data: { courseId: courseA.id, title: "Quiz 1" } });
    const question = await prisma.quizQuestion.create({ data: { quizId: quiz.id, question: "2+2?", optionA: "1", optionB: "2", optionC: "4", optionD: "5", correctOption: "C" } });
    const assignment = await prisma.assignment.create({ data: { courseId: courseA.id, title: "Essay", instructions: "Write" } });
    const submission = await prisma.assignmentSubmission.create({ data: { assignmentId: assignment.id, userId: student.id, answer: "My essay" } });

    const studentEnrollment = await prisma.enrollment.create({ data: { userId: student.id, courseId: courseA.id, admissionStatus: "APPROVED", paymentStatus: "PAYMENT_CONFIRMED", approvedAt: new Date() } });
    const applicantEnrollment = await prisma.enrollment.create({ data: { userId: applicant.id, courseId: courseA.id } });

    const existingSmtp = await prisma.setting.findUnique({ where: { key: "email_smtp_password" } });
    if (!existingSmtp) {
      await prisma.setting.create({ data: { key: "email_smtp_password", value: marker.smtp } });
      created.settingCreated = true;
    } else {
      marker.smtp = existingSmtp.value || marker.smtp;
    }

    const t = Object.fromEntries(Object.entries({ admin, lecA, lecB, student, applicant, locked }).map(([k, u]) => [k, createAccessToken(u)]));

    // ---- Item 1: role split ----
    let r = await call("GET", "/admin/student-grade-ranking", { token: t.student });
    check(1, "student -> grade ranking is 403", r.status === 403, `got ${r.status}`);
    r = await call("GET", "/admin/student-grade-ranking", { token: t.applicant });
    check(1, "unpaid applicant -> grade ranking is 403", r.status === 403, `got ${r.status}`);
    r = await call("GET", "/admin/student-grade-ranking", { token: t.admin });
    check(1, "admin -> grade ranking has no password/token fields", r.status === 200 && !SECRET_FIELD.test(r.text), `status ${r.status}`);
    r = await call("GET", `/admin/student-grade-ranking/${student.id}`, { token: t.admin });
    check(1, "admin -> grade ranking/:id has no password/token fields", r.status === 200 && !SECRET_FIELD.test(r.text), `status ${r.status}`);
    r = await call("GET", "/admin/users-roles", { token: t.admin });
    check(1, "admin -> users-roles has no password/token fields", r.status === 200 && !SECRET_FIELD.test(r.text), `status ${r.status}`);
    r = await call("GET", "/admin/users-roles", { token: t.lecB });
    check(1, "lecturer -> users-roles is 403", r.status === 403, `got ${r.status}`);

    r = await call("PATCH", `/admin/enrollments/${applicantEnrollment.id}/status`, { token: t.lecB, body: { action: "approve" } });
    const applicantAfter = await prisma.enrollment.findUnique({ where: { id: applicantEnrollment.id } });
    check(1, "unassigned lecturer -> approve admission is 403 and nothing changes", r.status === 403 && applicantAfter.admissionStatus !== "APPROVED", `got ${r.status}, admission ${applicantAfter.admissionStatus}`);
    r = await call("PATCH", "/admin/settings", { token: t.lecB, body: { bank_name: `Changed ${tag}` } });
    check(1, "unassigned lecturer -> settings write is 403", r.status === 403, `got ${r.status}`);
    r = await call("POST", `/admin/enrollments/${studentEnrollment.id}/certificate`, { token: t.lecB, body: {} });
    check(1, "unassigned lecturer -> certificate issue is 403", r.status === 403, `got ${r.status}`);
    r = await call("PATCH", `/admin/assignment-submissions/${submission.id}/grade`, { token: t.lecB, body: { score: 10 } });
    check(1, "unassigned lecturer -> grade other course's submission is 403", r.status === 403, `got ${r.status}`);

    r = await call("GET", "/admin/course-builder", { token: t.lecA });
    check(1, "lecturer A -> own course builder is 200", r.status === 200 && r.text.includes(`Course A ${tag}`), `got ${r.status}`);
    r = await call("PATCH", `/admin/assignment-submissions/${submission.id}/grade`, { token: t.lecA, body: { score: 80, feedback: "Good" } });
    check(1, "lecturer A -> grade own course's submission is 200", r.status === 200, `got ${r.status}`);
    r = await call("PATCH", `/admin/modules/${moduleA.id}`, { token: t.lecA, body: { title: "Module 1 (edited)" } });
    check(1, "lecturer A -> edit own course module is 200", r.status === 200, `got ${r.status}`);
    r = await call("PATCH", `/admin/modules/${moduleA.id}`, { token: t.lecB, body: { title: "hijack" } });
    check(1, "lecturer B -> edit course A module is 403", r.status === 403, `got ${r.status}`);
    r = await call("GET", "/staff/attendance-records", { token: t.lecA });
    check(1, "lecturer A -> staff attendance records is 200", r.status === 200, `got ${r.status}`);

    // ---- Item 2: public bootstrap ----
    r = await call("GET", "/public/bootstrap");
    check(2, "anonymous bootstrap is 200", r.status === 200, `got ${r.status}`);
    check(2, "anonymous bootstrap has no SMTP password", !r.text.includes(marker.smtp) && !r.text.includes("email_smtp_password"));
    check(2, "anonymous bootstrap has no lesson video/notes URLs", !r.text.includes(marker.video) && !r.text.includes(marker.notes));
    check(2, "anonymous bootstrap has no secret-looking setting keys", !Object.keys(r.json?.settings || {}).some((k) => /password|secret|token|key/i.test(k)));
    r = await call("GET", `/student/courses/${courseA.id}/learning`, { token: t.student });
    check(2, "enrolled student learning view still gets lesson video URL", r.status === 200 && r.text.includes(marker.video), `got ${r.status}`);

    // ---- Item 3: quiz answer key ----
    r = await call("GET", "/student/dashboard", { token: t.student });
    check(3, "student dashboard is 200 with no correctOption", r.status === 200 && !r.text.includes("correctOption"), `got ${r.status}`);
    check(3, "student dashboard settings have no SMTP password", !r.text.includes(marker.smtp));
    r = await call("GET", `/student/courses/${courseA.id}/learning`, { token: t.student });
    check(3, "student learning view has no correctOption", r.status === 200 && !r.text.includes("correctOption"), `got ${r.status}`);
    r = await call("POST", `/student/quizzes/${quiz.id}/attempt`, { token: t.student, body: { answers: { [question.id]: "C" } } });
    const right = r.json?.score ?? r.json?.attempt?.score;
    check(3, "quiz graded server-side: right answer scores 100", r.status < 300 && right === 100, `status ${r.status}, score ${right}`);
    r = await call("POST", `/student/quizzes/${quiz.id}/attempt`, { token: t.student, body: { answers: { [question.id]: "A" } } });
    const wrong = r.json?.score ?? r.json?.attempt?.score;
    check(3, "quiz graded server-side: wrong answer scores 0", r.status < 300 && wrong === 0, `status ${r.status}, score ${wrong}`);

    // ---- Item 4: live classes ----
    r = await call("POST", "/admin/live/start", { token: t.lecA, body: { title: `Live A ${tag}`, liveUrl: "https://zoom.us/j/1111111111", courseId: courseA.id } });
    // origin/main saves the session and then 500s on the email call, so fall back to a DB lookup by title.
    const liveA = r.json?.live?.id || (await prisma.liveSession.findFirst({ where: { title: `Live A ${tag}` } }))?.id;
    check(4, "lecturer A starts own course live class (201, no mail 500)", r.status === 201 && liveA, `got ${r.status}`);
    r = await call("GET", "/admin/live/classroom", { token: t.lecA });
    check(4, "lecturer A can see own live class in classroom", r.status === 200 && liveA && r.json?.liveSession?.id === liveA, `got ${r.status}, session ${r.json?.liveSession?.id}`);
    r = await call("POST", "/admin/live/start", { token: t.lecB, body: { title: `Live B ${tag}`, liveUrl: "https://zoom.us/j/2222222222", courseId: courseB.id } });
    const liveBStatus = r.status;
    const liveB = r.json?.live?.id || (await prisma.liveSession.findFirst({ where: { title: `Live B ${tag}` } }))?.id;
    const aAfterB = liveA ? await prisma.liveSession.findUnique({ where: { id: liveA } }) : null;
    check(4, "lecturer B starting a class does not end lecturer A's", liveBStatus === 201 && aAfterB?.active === true, `got ${liveBStatus}, A active=${aAfterB?.active}`);

    r = await call("POST", "/admin/live/stop", { token: t.student });
    const aAfterStudentStop = liveA ? await prisma.liveSession.findUnique({ where: { id: liveA } }) : null;
    check(4, "student -> live stop is 403 and nothing stops", r.status === 403 && aAfterStudentStop?.active === true, `got ${r.status}, A active=${aAfterStudentStop?.active}`);
    r = await call("POST", "/admin/live/stop", { token: t.lecB, body: { sessionId: liveA } });
    const aAfterBStop = liveA ? await prisma.liveSession.findUnique({ where: { id: liveA } }) : null;
    check(4, "lecturer B cannot stop lecturer A's class", r.status === 403 && aAfterBStop?.active === true, `got ${r.status}, A active=${aAfterBStop?.active}`);

    if (liveA) {
      const chat = await prisma.liveChatMessage.create({ data: { liveSessionId: liveA, userId: student.id, message: "hello" } });
      const q = await prisma.liveQuestion.create({ data: { liveSessionId: liveA, userId: student.id, question: "why?" } });
      r = await call("PATCH", `/admin/live/questions/${q.id}`, { token: t.student, body: { answer: "student answer" } });
      check(4, "student -> answer live question is 403", r.status === 403, `got ${r.status}`);
      r = await call("PATCH", `/admin/live/questions/${q.id}`, { token: t.lecB, body: { answer: "wrong lecturer" } });
      check(4, "lecturer B -> answer question in A's class is 403", r.status === 403, `got ${r.status}`);
      r = await call("PATCH", `/admin/live/questions/${q.id}`, { token: t.lecA, body: { answer: "lecturer answer" } });
      check(4, "lecturer A -> answer question in own class is 200", r.status === 200, `got ${r.status}`);
      r = await call("DELETE", `/admin/live/chat/${chat.id}`, { token: t.student });
      check(4, "student -> delete live chat is 403", r.status === 403, `got ${r.status}`);
      r = await call("DELETE", `/admin/live/chat/${chat.id}`, { token: t.lecB });
      check(4, "lecturer B -> delete chat in A's class is 403", r.status === 403, `got ${r.status}`);
      r = await call("DELETE", `/admin/live/chat/${chat.id}`, { token: t.lecA });
      check(4, "lecturer A -> delete chat in own class is 200", r.status === 200, `got ${r.status}`);
    }

    r = await call("POST", "/admin/live/stop", { token: t.lecA });
    const aAfterOwnStop = liveA ? await prisma.liveSession.findUnique({ where: { id: liveA } }) : null;
    const bAfterAStop = liveB ? await prisma.liveSession.findUnique({ where: { id: liveB } }) : null;
    check(4, "lecturer A stops own class only", r.status === 200 && aAfterOwnStop?.active === false && bAfterAStop?.active === true, `got ${r.status}, A=${aAfterOwnStop?.active}, B=${bAfterAStop?.active}`);

    r = await call("POST", `/courses/${courseA.id}/live/start`, { token: t.lecA, body: { title: `Course live ${tag}`, liveUrl: "https://zoom.us/j/3333333333" } });
    const courseLive = r.json?.liveSessionId || (await prisma.liveSession.findFirst({ where: { title: `Course live ${tag}` } }))?.id;
    check(4, "course go-live returns 201 (B4)", r.status === 201, `got ${r.status}`);
    if (courseLive) {
      r = await call("PATCH", `/courses/${courseA.id}/live/${courseLive}/recording`, { token: t.lecA, body: { recordingUrl: "https://youtube.com/watch?v=verify" } });
      check(4, "course recording returns 200 (B4)", r.status === 200, `got ${r.status}`);
      r = await call("PATCH", `/courses/${courseA.id}/live/${courseLive}/end`, { token: t.lecA });
      check(4, "course end returns 200 (B4)", r.status === 200, `got ${r.status}`);
    }
    r = await call("POST", "/admin/live/stop", { token: t.admin });
    check(4, "admin can still stop live classes", r.status === 200, `got ${r.status}`);

    // ---- Item 5: refresh limiter + lockout ----
    const refreshToken = createRefreshToken(student);
    await prisma.user.update({ where: { id: student.id }, data: { refreshTokenHash: refreshTokenHash(refreshToken) } });
    let cookie = `crobic_refresh=${refreshToken}`;
    const statuses = [];
    for (let i = 0; i < 10; i += 1) {
      r = await call("POST", "/auth/refresh", { cookie });
      statuses.push(r.status);
      const next = r.setCookies.find((c) => c.startsWith("crobic_refresh="));
      if (next) cookie = next.split(";")[0];
    }
    check(5, "refresh called 10 times in a row: all 200", statuses.every((s) => s === 200), statuses.join(","));

    r = await call("GET", "/auth/me", { token: t.locked });
    check(5, "locked account: already-authenticated session keeps working", r.status === 200, `got ${r.status}`);
    r = await call("POST", "/auth/login", { body: { email: locked.email, password: "wrong-password" } });
    if (r.status === 429) console.log("SKIP  [5] locked account: new login (login limiter hit; restart the API and rerun)");
    else check(5, "locked account: new login is still refused (423)", r.status === 423, `got ${r.status}`);
  } finally {
    // ---- cleanup ----
    const del = async (label, fn) => { try { await fn(); } catch (error) { console.log(`cleanup warning (${label}): ${error.message}`); } };
    await del("live sessions", () => prisma.liveSession.deleteMany({ where: { OR: [{ startedById: { in: created.users } }, { courseId: { in: created.courses } }] } }));
    await del("activity logs", () => prisma.adminActivityLog.deleteMany({ where: { adminId: { in: created.users } } }));
    await del("notifications", () => prisma.notification.deleteMany({ where: { userId: { in: created.users } } }));
    await del("courses", () => prisma.course.deleteMany({ where: { id: { in: created.courses } } }));
    await del("users", () => prisma.user.deleteMany({ where: { id: { in: created.users } } }));
    await del("programmes", () => prisma.programme.deleteMany({ where: { id: { in: created.programmes } } }));
    if (created.settingCreated) await del("setting", () => prisma.setting.delete({ where: { key: "email_smtp_password" } }));
    await prisma.$disconnect();
  }

  const failed = results.filter((x) => !x.ok);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed.`);
  process.exitCode = failed.length ? 1 : 0;
}

main().catch(async (error) => {
  console.error("verify-phase1 aborted:", error.message);
  process.exitCode = 2;
});
