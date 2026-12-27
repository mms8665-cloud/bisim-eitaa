import crypto from "node:crypto";

export const GROUP_LIMITS = Object.freeze({
  groupsCreatedPerUser: 1,
  membersPerGroup: 20,
  deputiesPerGroup: 4
});

export const GROUP_CATEGORIES = Object.freeze([
  "factory",
  "workshop",
  "warehouse",
  "security",
  "services",
  "other"
]);

export const GROUP_VISIBILITIES = Object.freeze([
  "private",
  "approval",
  "public"
]);

export function validateGroupCreation(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return { valid: false, error: "invalid_group_data" };
  }

  const ownerId = typeof input.ownerId === "string" ? input.ownerId.trim() : "";
  const name = typeof input.name === "string" ? input.name.trim() : "";
  const category = input.category;
  const visibility = input.visibility;

  if (!ownerId || ownerId.length > 128) {
    return { valid: false, error: "invalid_owner_id" };
  }
  if (!name || name.length > 60) {
    return { valid: false, error: "invalid_group_name" };
  }
  if (!GROUP_CATEGORIES.includes(category)) {
    return { valid: false, error: "invalid_group_category" };
  }
  if (!GROUP_VISIBILITIES.includes(visibility)) {
    return { valid: false, error: "invalid_group_visibility" };
  }

  return {
    valid: true,
    value: { ownerId, name, category, visibility }
  };
}

export function createGroupRecord(input, options = {}) {
  const validation = validateGroupCreation(input);
  if (!validation.valid) return validation;

  const id = typeof options.idFactory === "function"
    ? options.idFactory()
    : crypto.randomUUID();
  const createdAt = Number.isSafeInteger(options.createdAt)
    ? options.createdAt
    : Date.now();

  return {
    valid: true,
    group: {
      id,
      name: validation.value.name,
      category: validation.value.category,
      visibility: validation.value.visibility,
      createdBy: validation.value.ownerId,
      ownerId: validation.value.ownerId,
      maxMembers: GROUP_LIMITS.membersPerGroup,
      status: "active",
      createdAt,
      members: [{
        userId: validation.value.ownerId,
        role: "owner",
        joinedAt: createdAt,
        status: "active"
      }]
    }
  };
}

export function canCreateAnotherGroup(userId, groups) {
  if (typeof userId !== "string" || !userId.trim() || !Array.isArray(groups)) {
    return false;
  }
  const normalizedUserId = userId.trim();
  return !groups.some((group) =>
    group && group.ownerId === normalizedUserId && group.status !== "deleted"
  );
}

export function canAddGroupMember(group) {
  if (!group || !Array.isArray(group.members) ||
      !Number.isSafeInteger(group.maxMembers) || group.maxMembers < 1) {
    return false;
  }
  return group.status === "active" &&
    group.members.filter((member) => member && member.status === "active").length < group.maxMembers;
}

export function canAppointDeputy(group) {
  if (!group || !Array.isArray(group.members) || group.status !== "active") {
    return false;
  }
  const activeDeputies = group.members.filter(
    (member) => member && member.role === "deputy" && member.status === "active"
  ).length;
  return activeDeputies < GROUP_LIMITS.deputiesPerGroup;
}
