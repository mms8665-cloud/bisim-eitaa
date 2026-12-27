import test from "node:test";
import assert from "node:assert/strict";
import {
  GROUP_LIMITS,
  GROUP_CATEGORIES,
  GROUP_VISIBILITIES,
  validateGroupCreation,
  createGroupRecord,
  canCreateAnotherGroup,
  canAddGroupMember,
  canAppointDeputy
} from "./groups.js";

const validInput = {
  ownerId: "eitaa-user-100",
  name: "گروه کارخانه",
  category: "factory",
  visibility: "private"
};

test("free groups have a fixed maximum capacity of exactly 20 members", () => {
  assert.equal(GROUP_LIMITS.membersPerGroup, 20);
});

test("group creation accepts the agreed initial group fields", () => {
  const result = validateGroupCreation(validInput);
  assert.equal(result.valid, true);
  assert.deepEqual(result.value, validInput);
  assert.deepEqual(GROUP_CATEGORIES, [
    "factory", "workshop", "warehouse", "security", "services", "other"
  ]);
  assert.deepEqual(GROUP_VISIBILITIES, ["private", "approval", "public"]);
});

test("group creation rejects missing or invalid fields", () => {
  assert.equal(validateGroupCreation(null).error, "invalid_group_data");
  assert.equal(validateGroupCreation({ ...validInput, ownerId: "" }).error, "invalid_owner_id");
  assert.equal(validateGroupCreation({ ...validInput, name: " ".repeat(2) }).error, "invalid_group_name");
  assert.equal(validateGroupCreation({ ...validInput, category: "unknown" }).error, "invalid_group_category");
  assert.equal(validateGroupCreation({ ...validInput, visibility: "open" }).error, "invalid_group_visibility");
});

test("new group starts with its creator as owner and first member", () => {
  const result = createGroupRecord(validInput, {
    idFactory: () => "group-test-id",
    createdAt: 123456
  });
  assert.equal(result.valid, true);
  assert.equal(result.group.id, "group-test-id");
  assert.equal(result.group.createdBy, validInput.ownerId);
  assert.equal(result.group.ownerId, validInput.ownerId);
  assert.equal(result.group.maxMembers, GROUP_LIMITS.membersPerGroup);
  assert.deepEqual(result.group.members, [{
    userId: validInput.ownerId,
    role: "owner",
    joinedAt: 123456,
    status: "active"
  }]);
});

test("the one-group limit follows current ownership, not original creation", () => {
  const groups = [{
    createdBy: "eitaa-user-100",
    ownerId: "eitaa-user-200",
    status: "active"
  }];
  assert.equal(canCreateAnotherGroup("eitaa-user-100", groups), true);
  assert.equal(canCreateAnotherGroup("eitaa-user-200", groups), false);
});

test("a deleted group no longer occupies its former owner's free-group slot", () => {
  const groups = [{
    createdBy: "eitaa-user-100",
    ownerId: "eitaa-user-100",
    status: "deleted"
  }];
  assert.equal(canCreateAnotherGroup("eitaa-user-100", groups), true);
});

test("a suspended group continues to occupy its current owner's free-group slot", () => {
  const groups = [{
    createdBy: "eitaa-user-100",
    ownerId: "eitaa-user-200",
    status: "suspended"
  }];
  assert.equal(canCreateAnotherGroup("eitaa-user-200", groups), false);
});

test("group member limit counts only active members", () => {
  const group = {
    status: "active",
    maxMembers: GROUP_LIMITS.membersPerGroup,
    members: Array.from({ length: 19 }, (_, index) => ({
      userId: String(index),
      role: "member",
      status: "active"
    }))
  };
  assert.equal(canAddGroupMember(group), true);
  group.members.push({ userId: "20", role: "member", status: "active" });
  assert.equal(canAddGroupMember(group), false);
  group.members[0].status = "removed";
  assert.equal(canAddGroupMember(group), true);
});

test("no more than four active deputies can be appointed", () => {
  const group = {
    status: "active",
    members: Array.from({ length: GROUP_LIMITS.deputiesPerGroup }, (_, index) => ({
      userId: String(index),
      role: "deputy",
      status: "active"
    }))
  };
  assert.equal(canAppointDeputy(group), false);
  group.members[0].status = "removed";
  assert.equal(canAppointDeputy(group), true);
});
