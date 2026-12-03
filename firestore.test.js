const {
  initializeTestEnvironment,
  assertFails,
  assertSucceeds,
} = require("@firebase/rules-unit-testing");
const { test, before, after, beforeEach } = require("node:test");
const fs = require("node:fs");

let testEnv;
const PROJECT_ID = process.env.GCP_PROJECT || "demo-no-project";
const ALICE_UID = "alice_student_1";
const BOB_UID = "bob_student_2";
const ADMIN_UID = "admin_safwat";
const ADMIN_EMAIL = "ahmadsafwat550@gmail.com";

const [emulatorHost, emulatorPortStr] = (
  process.env.FIRESTORE_EMULATOR_HOST || "127.0.0.1:8085"
).split(":");
const emulatorPort = parseInt(emulatorPortStr, 10);

function pastDate(msOffset = 5000) {
  return new Date(Date.now() - msOffset);
}

function futureDate(msOffset = 86400000) {
  return new Date(Date.now() + msOffset);
}

function makeStudentPayload(uid, overrides = {}) {
  const now = pastDate(5000);
  return {
    userId: uid,
    fullName: "Youssef Ahmed",
    email: "youssef@example.com",
    phone: "01012345678",
    curriculumSystem: "GENERAL_SECONDARY",
    gradeLevel: "Grade 12",
    academicYear: "2025/2026",
    subscriptionStatus: "NONE",
    subscriptionPlanPriceEgp: 400,
    cumulativeScore: 0,
    weeklyScore: 0,
    monthlyScore: 0,
    totalPossibleScore: 0,
    examsCompleted: 0,
    weakAreas: [],
    suspended: false,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

before(async () => {
  const rules = fs.readFileSync("./firestore.rules", "utf8");
  testEnv = await initializeTestEnvironment({
    projectId: PROJECT_ID,
    firestore: {
      rules,
      host: emulatorHost,
      port: emulatorPort,
    },
  });
});

after(async () => {
  if (testEnv) {
    await testEnv.cleanup();
  }
});

beforeEach(async () => {
  if (testEnv) {
    await testEnv.clearFirestore();
  }
});

test("Unauthenticated users are denied across all collections", async () => {
  const unauthDb = testEnv.unauthenticatedContext().firestore();
  await assertFails(unauthDb.collection("students").doc(ALICE_UID).get());
  await assertFails(unauthDb.collection("materials").where("published", "==", true).get());
  await assertFails(unauthDb.collection("questions").where("published", "==", true).get());
  await assertFails(unauthDb.collection("exams").where("published", "==", true).get());
  await assertFails(unauthDb.collection("leaderboard_entries").get());
  await assertFails(
    unauthDb.collection("students").doc(ALICE_UID).set(makeStudentPayload(ALICE_UID))
  );
});

test("Student registration enforces NONE subscription, zero scores, no id field, and blocks PII cross-reads", async () => {
  const aliceDb = testEnv.authenticatedContext(ALICE_UID, {
    email: "alice@example.com",
    email_verified: true,
  }).firestore();
  const bobDb = testEnv.authenticatedContext(BOB_UID, {
    email: "bob@example.com",
    email_verified: true,
  }).firestore();

  // Valid initial registration
  await assertSucceeds(
    aliceDb.collection("students").doc(ALICE_UID).set(makeStudentPayload(ALICE_UID))
  );

  // Reject self-activating subscription on create
  await assertFails(
    bobDb
      .collection("students")
      .doc(BOB_UID)
      .set(makeStudentPayload(BOB_UID, { subscriptionStatus: "ACTIVE" }))
  );

  // Reject @DocumentId `id` field in payload
  await assertFails(
    bobDb
      .collection("students")
      .doc(BOB_UID)
      .set(makeStudentPayload(BOB_UID, { id: BOB_UID }))
  );

  // Bob cannot read Alice's student PII or list students
  await assertFails(bobDb.collection("students").doc(ALICE_UID).get());
  await assertFails(bobDb.collection("students").get());

  // Alice can update allowed profile fields
  await assertSucceeds(
    aliceDb.collection("students").doc(ALICE_UID).update({
      fullName: "Youssef A. Hassan",
      curriculumSystem: "BACCALAUREATE",
      gradeLevel: "Grade 11",
      updatedAt: pastDate(1000),
    })
  );

  // Alice cannot self-activate subscription or unsuspend via update
  await assertFails(
    aliceDb.collection("students").doc(ALICE_UID).update({
      subscriptionStatus: "ACTIVE",
      updatedAt: pastDate(1000),
    })
  );
  await assertFails(
    aliceDb.collection("students").doc(ALICE_UID).update({
      suspended: true,
      updatedAt: pastDate(1000),
    })
  );
});

test("Leaderboard entries allow public signed-in reads without PII and restrict writes to owner", async () => {
  const aliceDb = testEnv.authenticatedContext(ALICE_UID).firestore();
  const bobDb = testEnv.authenticatedContext(BOB_UID).firestore();

  await assertSucceeds(
    aliceDb.collection("leaderboard_entries").doc(ALICE_UID).set({
      userId: ALICE_UID,
      displayName: "Youssef Ahmed",
      curriculumSystem: "GENERAL_SECONDARY",
      gradeLevel: "Grade 12",
      cumulativeScore: 95,
      weeklyScore: 45,
      monthlyScore: 95,
      examsCompleted: 2,
      averagePercent: 95.0,
      weekKey: "2026-W49",
      monthKey: "2026-12",
      updatedAt: pastDate(1000),
    })
  );

  await assertSucceeds(bobDb.collection("leaderboard_entries").get());
  await assertFails(
    bobDb.collection("leaderboard_entries").doc(ALICE_UID).update({
      weeklyScore: 999,
      updatedAt: pastDate(1000),
    })
  );
});

test("Premium content gating enforces active non-expired subscription server-side", async () => {
  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    const db = ctx.firestore();
    await db.collection("students").doc(ALICE_UID).set(makeStudentPayload(ALICE_UID));
    await db.collection("students").doc(BOB_UID).set(
      makeStudentPayload(BOB_UID, {
        subscriptionStatus: "ACTIVE",
        subscriptionStartAt: pastDate(86400000),
        subscriptionExpiresAt: futureDate(86400000 * 25),
      })
    );
    await db.collection("material_bodies").doc("mat_free").set({
      materialId: "mat_free",
      contentBody: "Free Unit 1 Grammar Summary",
      keyPoints: ["Past Simple vs Past Continuous"],
      freePreview: true,
      updatedAt: pastDate(5000),
    });
    await db.collection("material_bodies").doc("mat_paid").set({
      materialId: "mat_paid",
      contentBody: "Premium Unit 4 Revision Notes",
      keyPoints: ["Modal Verbs of Deduction"],
      freePreview: false,
      updatedAt: pastDate(5000),
    });
    await db.collection("question_solutions").doc("q_paid").set({
      questionId: "q_paid",
      correctAnswer: "had left",
      explanation: "Past perfect precedes past simple.",
      freePreview: false,
      updatedAt: pastDate(5000),
    });
    await db.collection("exam_papers").doc("exam_paid").set({
      examId: "exam_paid",
      questionIds: ["q_paid"],
      freePreview: false,
      updatedAt: pastDate(5000),
    });
  });

  const aliceDb = testEnv.authenticatedContext(ALICE_UID).firestore();
  const bobDb = testEnv.authenticatedContext(BOB_UID).firestore();

  // Unsubscribed Alice can read free preview, denied on paid content
  await assertSucceeds(aliceDb.collection("material_bodies").doc("mat_free").get());
  await assertFails(aliceDb.collection("material_bodies").doc("mat_paid").get());
  await assertFails(aliceDb.collection("question_solutions").doc("q_paid").get());
  await assertFails(aliceDb.collection("exam_papers").doc("exam_paid").get());

  // Subscribed Bob can access all paid content
  await assertSucceeds(bobDb.collection("material_bodies").doc("mat_paid").get());
  await assertSucceeds(bobDb.collection("question_solutions").doc("q_paid").get());
  await assertSucceeds(bobDb.collection("exam_papers").doc("exam_paid").get());

  // Expired subscription blocks access even if status string was still ACTIVE
  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    await ctx.firestore().collection("students").doc(BOB_UID).update({
      subscriptionExpiresAt: pastDate(60000),
    });
  });
  await assertFails(bobDb.collection("material_bodies").doc("mat_paid").get());
});

test("Payments allow student PENDING submission, block self-verification, and enforce admin verification", async () => {
  const aliceDb = testEnv.authenticatedContext(ALICE_UID).firestore();
  const spoofedAdminDb = testEnv.authenticatedContext("spoof_uid", {
    email: ADMIN_EMAIL,
    email_verified: false,
  }).firestore();
  const realAdminDb = testEnv.authenticatedContext(ADMIN_UID, {
    email: ADMIN_EMAIL,
    email_verified: true,
  }).firestore();

  await assertSucceeds(
    aliceDb.collection("payments").doc("pay_1").set({
      userId: ALICE_UID,
      studentName: "Youssef Ahmed",
      studentEmail: "youssef@example.com",
      amountEgp: 400,
      paymentMethod: "InstaPay",
      referenceCode: "INSTA-99210",
      notes: "Monthly subscription",
      status: "PENDING",
      planMonth: "2026-12",
      createdAt: pastDate(5000),
      updatedAt: pastDate(5000),
    })
  );

  // Student cannot submit VERIFIED payment directly or verify existing payment
  await assertFails(
    aliceDb.collection("payments").doc("pay_2").set({
      userId: ALICE_UID,
      studentName: "Youssef Ahmed",
      studentEmail: "youssef@example.com",
      amountEgp: 400,
      paymentMethod: "InstaPay",
      referenceCode: "FAKE-123",
      notes: "",
      status: "VERIFIED",
      planMonth: "2026-12",
      createdAt: pastDate(5000),
      updatedAt: pastDate(5000),
    })
  );
  await assertFails(
    aliceDb.collection("payments").doc("pay_1").update({
      status: "VERIFIED",
      updatedAt: pastDate(1000),
    })
  );

  // Unverified admin email spoof fails
  await assertFails(
    spoofedAdminDb.collection("payments").doc("pay_1").update({
      status: "VERIFIED",
      verifiedBy: ADMIN_EMAIL,
      verifiedAt: pastDate(1000),
      updatedAt: pastDate(1000),
    })
  );

  // Verified admin succeeds
  await assertSucceeds(
    realAdminDb.collection("payments").doc("pay_1").update({
      status: "VERIFIED",
      verifiedBy: ADMIN_EMAIL,
      verifiedAt: pastDate(1000),
      updatedAt: pastDate(1000),
    })
  );

  // Filtered student query succeeds; unfiltered student query fails
  await assertSucceeds(
    aliceDb.collection("payments").where("userId", "==", ALICE_UID).get()
  );
  await assertFails(aliceDb.collection("payments").get());
});

test("Exam attempts and admin content management enforce ownership and role permissions", async () => {
  const aliceDb = testEnv.authenticatedContext(ALICE_UID).firestore();
  const bobDb = testEnv.authenticatedContext(BOB_UID).firestore();
  const adminDb = testEnv.authenticatedContext(ADMIN_UID, {
    email: ADMIN_EMAIL,
    email_verified: true,
  }).firestore();

  // Student creates own exam attempt
  await assertSucceeds(
    aliceDb.collection("exam_attempts").doc("att_1").set({
      userId: ALICE_UID,
      studentName: "Youssef Ahmed",
      examId: "weekly_1",
      examTitle: "Week 1 Grammar & Vocab Assessment",
      examType: "WEEKLY",
      curriculumSystem: "GENERAL_SECONDARY",
      gradeLevel: "Grade 12",
      score: 18,
      totalMarks: 20,
      percentage: 90.0,
      correctCount: 18,
      totalQuestions: 20,
      durationSeconds: 600,
      weakSections: ["Translation"],
      weekKey: "2026-W49",
      monthKey: "2026-12",
      submittedAt: pastDate(2000),
    })
  );

  // Student cannot tamper with attempt or read other student's attempts
  await assertFails(
    aliceDb.collection("exam_attempts").doc("att_1").update({ score: 20 })
  );
  await assertFails(bobDb.collection("exam_attempts").doc("att_1").get());
  await assertSucceeds(
    aliceDb.collection("exam_attempts").where("userId", "==", ALICE_UID).get()
  );
  await assertFails(aliceDb.collection("exam_attempts").get());

  // Admin manages settings and questions; students cannot
  const settingsPayload = {
    teacherName: "Safwat Mohamed Quotb",
    teacherTitle: "Senior English Lecturer",
    contactPhonePrimary: "0114 280 7919",
    contactPhoneSecondary: "0122 917 4386",
    subscriptionPriceEgp: 400,
    currency: "EGP",
    activeAcademicYear: "2025/2026",
    supportedSystems: ["GENERAL_SECONDARY", "BACCALAUREATE"],
    supportedGrades: ["Grade 10", "Grade 11", "Grade 12"],
    enabledSections: ["Grammar", "Vocabulary"],
    paymentMethods: ["InstaPay", "Vodafone Cash", "Fawry Pay", "Manual Verification"],
    paymentInstructions: "Transfer 400 EGP and enter the reference code.",
    maintenanceMode: false,
    updatedAt: pastDate(1000),
  };
  await assertFails(aliceDb.collection("app_settings").doc("global").set(settingsPayload));
  await assertSucceeds(adminDb.collection("app_settings").doc("global").set(settingsPayload));
  await assertSucceeds(aliceDb.collection("app_settings").doc("global").get());
});
