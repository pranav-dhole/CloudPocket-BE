import { User } from "../models/userModel.js";
import { Folder } from "../models/folderModel.js";
import { File } from "../models/fileModel.js";
import path from "path";
import { unlink } from "fs/promises";
import mongoose, { Types } from "mongoose";
import bcrypt from "bcrypt";
import { Session } from "../models/sessionModel.js";
import { OTP } from "../models/Otpmodel.js";
import { rm } from "fs/promises";
import { getFolderContentsRecursive } from "../utils/getFolderContentsRecursive.js";
import { STORAGE_PATH } from "../utils/paths.js";
import { redisClient } from "../utils/redisClient.js";
import {
  emailLookupSchema,
  loginSchema,
  registerSchema,
} from "../validators/authSchema.js";

const ROLE_HIERARCHY = {
  User: 1,
  Manager: 2,
  Admin: 3,
  Owner: 4,
};

function toObjectId(id) {
  if (typeof id !== "string" || !Types.ObjectId.isValid(id)) {
    return null;
  }
  return new Types.ObjectId(id);
}

async function getRedisSessionsByUserId(userId) {
  const res = await redisClient.ft.search(
    "userIdIdx",
    `@userId:{${userId.toString()}}`,
    {
      RETURN: [],
      LIMIT: { from: 0, size: 100 },
    },
  );
  return res.documents || [];
}

async function deleteAllRedisSessionsForUser(userId) {
  const docs = await getRedisSessionsByUserId(userId);
  for (const doc of docs) {
    if (doc.id) {
      await redisClient.json.del(doc.id);
    }
  }
}

async function deleteFolderTreeAndFiles(folderObjectId, userId) {
  const { folderIds, fileIds } = await getFolderContentsRecursive(
    folderObjectId,
    userId,
  );
  const allFolderIds = Array.from(
    new Set([
      ...folderIds.map((id) => id.toString()),
      folderObjectId.toString(),
    ]),
  ).map((id) => new Types.ObjectId(id));

  const extractedFileIds = fileIds.map((file) => file._id);

  await Promise.all([
    File.deleteMany({ _id: { $in: extractedFileIds } }),
    Folder.deleteMany({ _id: { $in: allFolderIds } }),
  ]);

  await Promise.all(
    fileIds.map((file) => {
      const filePath = path.join(
        STORAGE_PATH,
        `${file._id.toString()}${file.fileExtension || ""}`,
      );
      return unlink(filePath).catch((err) => {
        if (err.code !== "ENOENT") {
          console.warn("Failed to remove file from disk:", filePath, err);
        }
      });
    }),
  );
}

export async function registerUser(req, res) {
  const parsed = registerSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ message: parsed.error.issues[0].message });
  }

  const cleanName = parsed.data.name.trim();
  const cleanEmail = parsed.data.email.trim().toLowerCase();
  const password = parsed.data.password;

  if (cleanName.length < 3) {
    return res
      .status(400)
      .json({ message: "Name must be at least 3 characters long" });
  }

  const session = await mongoose.startSession();
  try {
    const rootFolderId = new Types.ObjectId();
    const newUserId = new Types.ObjectId();

    session.startTransaction();

    const otpDocument = await OTP.findOne({
      email: cleanEmail,
      verified: true,
    }).session(session);

    if (!otpDocument) {
      await session.abortTransaction();
      return res
        .status(400)
        .json({ message: "Email not verified. Please verify OTP first." });
    }

    await Folder.create(
      [
        {
          _id: rootFolderId,
          name: `root-${email}`,
          parentFolderId: null,
          userId: newUserId,
        },
      ],
      { session },
    );

    await User.create(
      [
        {
          _id: newUserId,
          name: cleanName,
          email: cleanEmail,
          password,
          rootFolderId,
        },
      ],
      { session },
    );

    await otpDocument.deleteOne({ session });
    await session.commitTransaction();

    return res.status(201).json({ message: "Account registered successfully" });
  } catch (err) {
    await session.abortTransaction();
    console.log("Registration error:", err);

    if (err.name === "ValidationError") {
      return res.status(400).json({
        message: Object.values(err.errors).map((e) => e.message),
      });
    }

    if (err.code === 11000 && err.keyValue?.email) {
      return res.status(409).json({
        message:
          "User with such email already exists, please try with another email",
      });
    }

    return res
      .status(500)
      .json({ message: "Internal server error while registering" });
  } finally {
    await session.endSession();
  }
}

export async function loginUser(req, res) {
  try {
    const parsed = loginSchema.safeParse(req.body);
    if (!parsed.success) {
      console.log(parsed.error.issues[0].message);
      return res.status(400).json({ message: "Invalid Credentials" });
    }

    const cleanEmail = parsed.data.email.trim().toLowerCase();
    const password = String(parsed.data.password);

    const user = await User.findOne({
      email: cleanEmail,
      isDeleted: { $ne: true },
    });
    if (!user) {
      return res.status(401).json({ message: "Invalid Credentials" });
    }

    const isPasswordCorrect = await user.comparePassword(password);
    if (!isPasswordCorrect) {
      return res.status(401).json({ message: "Invalid Credentials" });
    }

    const sessions = await redisClient.ft.search(
      "userIdIdx",
      `@userId:{${user._id}}`,
      {
        RETURN: [],
        SORTBY: {
          BY: "createdAt",
          DIRECTION: "ASC",
        },
        LIMIT: {
          from: 0,
          size: 1,
        },
      },
    );

    if (sessions.total >= 2 && sessions.documents[0]?.id) {
      await redisClient.json.del(sessions.documents[0].id);
    }

    const sessionRandomId = crypto.randomUUID();
    const redisKey = `session:${sessionRandomId}`;
    await redisClient.json.set(redisKey, "$", {
      userId: user._id,
      purpose: "normal",
      createdAt: Date.now(),
    });

    await redisClient.expire(redisKey, 60 * 60);

    res.cookie("sid", sessionRandomId, {
      httpOnly: true,
      sameSite: "lax",
      signed: true,
      maxAge: 60 * 60 * 1000,
    });

    return res.status(201).json({ message: "Logged in successfully" });
  } catch (err) {
    console.error(err);
    return res
      .status(500)
      .json({ message: "Internal server error while logging in" });
  }
}

export async function logoutUser(req, res) {
  const sid = req.signedCookies?.sid;
  if (sid) {
    await redisClient.json.del(`session:${sid}`);
  }

  res.clearCookie("sid", {
    httpOnly: true,
    sameSite: "lax",
  });

  return res.status(200).json({ message: "Logged out successfully" });
}

export async function logoutUsers(req, res) {
  try {
    const userId = req.user?._id;
    if (userId) {
      await deleteAllRedisSessionsForUser(userId);
    }

    res.clearCookie("sid", {
      httpOnly: true,
      sameSite: "lax",
    });

    return res
      .status(200)
      .json({ message: "Logged out successfully from all devices" });
  } catch (err) {
    console.error("Logout All Error:", err);
    return res.status(500).json({ message: "Internal server error" });
  }
}

export function userBasicInfo(req, res) {
  return res
    .status(200)
    .json({ name: req.user.name, email: req.user.email, role: req.user.role });
}

export async function allUsersInfo(req, res) {
  try {
    if (req.user.role !== "User") {
      const currentUserId = req.user._id;
      let allUsers = [];
      if (req.user.role === "Owner") {
        allUsers = await User.find({
          _id: { $ne: currentUserId },
          role: { $ne: "Owner" },
        })
          .lean()
          .select("name email _id isDeleted role");
      } else {
        allUsers = await User.find({
          _id: { $ne: currentUserId },
          role: { $nin: ["Admin", "Owner"] },
          isDeleted: false,
        })
          .lean()
          .select("name email _id isDeleted role");
      }

      const activeUserIds = new Set();
      await Promise.all(
        allUsers.map(async (u) => {
          const docs = await getRedisSessionsByUserId(u._id);
          if (docs.length > 0) {
            activeUserIds.add(u._id.toString());
          }
        }),
      );

      const transformedUsers = allUsers.map(
        ({ _id, name, email, isDeleted, role }) => ({
          id: _id.toString(),
          name,
          email,
          isLoggedIn: activeUserIds.has(_id.toString()),
          isDeleted,
          role,
        }),
      );

      return res.status(200).json(transformedUsers);
    }

    return res
      .status(403)
      .json({ message: "You are not authorized to access this page" });
  } catch (err) {
    console.log(err);
    return res
      .status(500)
      .json({ message: "Error while fetching all users data" });
  }
}

export async function logoutByAdmin(req, res) {
  try {
    if (req.user.role === "User") {
      return res
        .status(403)
        .json({ message: "You are not authorized to logout users" });
    }

    const targetObjectId = toObjectId(req.body?.userId);
    if (!targetObjectId) {
      return res.status(400).json({ message: "Valid userId is required" });
    }

    const targetUser = await User.findById(targetObjectId).select("role");
    if (!targetUser) {
      return res.status(404).json({ message: "User not found" });
    }

    if (
      ROLE_HIERARCHY[targetUser.role] >= ROLE_HIERARCHY[req.user.role] &&
      !targetObjectId.equals(req.user._id)
    ) {
      return res.status(403).json({
        message: "You cannot logout a user with equal or higher rank",
      });
    }

    await deleteAllRedisSessionsForUser(targetObjectId);
    return res.status(200).json({ message: "Logged out user successfully" });
  } catch (err) {
    console.log(err);
    return res
      .status(500)
      .json({ message: "Error while logging out user through admin auth" });
  }
}

export async function deleteByAdmin(req, res) {
  try {
    if (!["Admin", "Owner"].includes(req.user.role)) {
      return res
        .status(403)
        .json({ message: "You are not authorized to delete users" });
    }

    if (!["Admin", "Owner"].includes(req.user.role)) {
      return res
        .status(403)
        .json({ message: "You are not authorized to delete users" });
    }

    const targetObjectId = toObjectId(req.body?.userId);
    if (!targetObjectId) {
      return res
        .status(400)
        .json({ message: "Valid userId is required in request body" });
    }

    if (targetObjectId.equals(req.user._id)) {
      return res.status(400).json({
        message: "Action denied: You cannot delete your own account.",
      });
    }

    const targetUser = await User.findById(targetObjectId);
    if (!targetUser) {
      return res.status(404).json({ message: "User not found" });
    }

    if (ROLE_HIERARCHY[targetUser.role] >= ROLE_HIERARCHY[req.user.role]) {
      return res.status(403).json({
        message: "You cannot delete a user with equal or higher rank.",
      });
    }

    await deleteAllRedisSessionsForUser(targetObjectId);

    if (targetUser.rootFolderId) {
      const folder = await Folder.findById(targetUser.rootFolderId)
        .lean()
        .select("_id userId");
      if (folder && folder.userId.equals(targetObjectId)) {
        await deleteFolderTreeAndFiles(folder._id, targetObjectId);
      }
    }

    await targetUser.deleteOne();
    return res.status(200).json({ message: "Deleted user successfully" });
  } catch (err) {
    console.log(err);
    return res
      .status(500)
      .json({ message: "Error while deleting user through admin auth" });
  }
}

export async function softDeleteByAdmin(req, res) {
  try {
    if (!["Admin", "Owner"].includes(req.user.role)) {
      return res
        .status(403)
        .json({ message: "You are not authorized to soft delete users" });
    }

    const targetObjectId = toObjectId(req.body?.userId);
    if (!targetObjectId) {
      return res
        .status(400)
        .json({ message: "Valid userId is required in request body" });
    }

    if (targetObjectId.equals(req.user._id)) {
      return res.status(400).json({
        message: "Action denied: You cannot soft delete your own account.",
      });
    }

    const targetUser = await User.findById(targetObjectId);
    if (!targetUser) {
      return res.status(404).json({ message: "User not found" });
    }

    if (ROLE_HIERARCHY[targetUser.role] >= ROLE_HIERARCHY[req.user.role]) {
      return res.status(403).json({
        message: "You cannot soft delete a user with equal or higher rank.",
      });
    }

    targetUser.isDeleted = true;
    targetUser.deletedAt = new Date();
    await targetUser.save();

    await deleteAllRedisSessionsForUser(targetObjectId);

    return res.status(200).json({ message: "User soft deleted successfully" });
  } catch (err) {
    console.log(err);
    return res
      .status(500)
      .json({ message: "Error while soft deleting user through admin auth" });
  }
}

export async function recoverSoftDeletedUser(req, res) {
  try {
    if (req.user.role !== "Owner") {
      return res
        .status(403)
        .json({ message: "You are not authorized to recover users" });
    }

    const targetObjectId = toObjectId(req.body?.userId);
    if (!targetObjectId) {
      return res
        .status(400)
        .json({ message: "Valid userId is required in request body" });
    }

    const user = await User.findByIdAndUpdate(
      targetObjectId,
      {
        isDeleted: false,
        deletedAt: null,
      },
      { new: true },
    );

    if (!user) {
      return res.status(404).json({ message: "User not found" });
    }

    return res.status(200).json({ message: "User recovered successfully" });
  } catch (err) {
    console.log(err);
    return res
      .status(500)
      .json({ message: "Error while recovering user through owner auth" });
  }
}

export async function changeUserRoles(req, res) {
  try {
    const currentUserRole = req.user.role;
    const targetObjectId = toObjectId(req.body?.userId);
    const { newRole } = req.body;
    if (!targetObjectId) {
      return res.status(400).json({ error: "Valid userId is required." });
    }

    if (targetObjectId.equals(req.user._id)) {
      return res
        .status(400)
        .json({ error: "You cannot change your own role." });
    }

    if (!newRole || !ROLE_HIERARCHY[newRole] || newRole === "Owner") {
      return res.status(400).json({ error: "Invalid or disallowed role." });
    }

    if (ROLE_HIERARCHY[newRole] >= ROLE_HIERARCHY[currentUserRole]) {
      return res.status(403).json({
        error: "You cannot assign a role equal to or higher than your own.",
      });
    }

    const targetUser = await User.findById(targetObjectId);
    if (!targetUser) {
      return res.status(404).json({ error: "Target user not found." });
    }

    if (ROLE_HIERARCHY[targetUser.role] >= ROLE_HIERARCHY[currentUserRole]) {
      return res.status(403).json({
        error:
          "You cannot modify the role of a user with equal or higher rank.",
      });
    }

    targetUser.role = newRole;
    await targetUser.save();

    return res.status(200).json({ message: "User role changed successfully" });
  } catch (err) {
    console.log(err);
    return res.status(500).json({ message: "Error while changing user roles" });
  }
}
