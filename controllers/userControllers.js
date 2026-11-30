import { User } from "../models/userModel.js";
import { Folder } from "../models/folderModel.js";
import { File } from "../models/fileModel.js";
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

export async function registerUser(req, res) {
  const { name, email, password } = req.body;
  if (!name || name.trim().length < 3) {
    return res.status(400).json({
      message: "Name must be at least 3 characters long",
    });
  }

  const parsed = registerSchema.safeParse({ name, email, password });
  if (!parsed.success) {
    return res.status(400).json({ message: parsed.error.issues[0].message });
  }

  const session = await mongoose.startSession();
  try {
    const rootFolderId = new Types.ObjectId();
    const newUserId = new Types.ObjectId();

    session.startTransaction();

    const parsed = emailLookupSchema.safeParse(email);
    if (!parsed.success) {
      return res.status(400).json({ message: parsed.error.issues[0].message });
    }

    const otpDocument = await OTP.findOne({ email, verified: true }).session(
      session,
    );
    if (!otpDocument) {
      return res
        .status(400)
        .json({ message: "Email not verified. Please verify OTP first." });
    }

    const rootFolder = await Folder.create(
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
          name,
          email,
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
  const { email, password } = req.body;
  try {
    const parsed = loginSchema.safeParse({ email, password });
    if (!parsed.success) {
      console.log(parsed.error.issues[0].message);
      return res.status(400).json({ message: "Invalid Credentials" });
    }

    const user = await User.findOne({ email, isDeleted: { $ne: true } });
    if (!user) {
      return res.status(401).json({ message: "Invalid Credentials" });
    }

    const isPasswordCorrect = await user.comparePassword(String(password));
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

    if (sessions.total >= 2) {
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
  const { sid } = req.signedCookies;
  if (sid) {
    await redisClient.json.del(`session:${sid}`);
  }

  res.clearCookie("sid", {
    httpOnly: true,
    sameSite: "lax",
    maxAge: 0,
  });

  return res.status(200).json({ message: "Logged out successfully" });
}

export async function logoutUsers(req, res) {
  try {
    const { sid } = req.signedCookies;
    const session = await Session.findById(sid);

    if (session) {
      await Session.deleteMany({ userId: session.userId });
    }
    res.clearCookie("sid", {
      httpOnly: true,
      sameSite: "lax",
      maxAge: 0,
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
      let allUsers = undefined;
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

      const allSessions = await Session.find().lean().select("userId");
      const allSessionsSet = new Set(
        allSessions.map(({ userId }) => userId.toString()),
      );

      const transformedUsers = allUsers.map(
        ({ _id, name, email, isDeleted, role }) => ({
          id: _id.toString(),
          name,
          email,
          isLoggedIn: allSessionsSet.has(_id.toString()),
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
    const { userId } = req.body;
    await Session.deleteMany({ userId });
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
    if (req.user.role !== "Admin") {
      return res
        .status(403)
        .json({ message: "You are not authorized to delete users" });
    }

    const { userId } = req.body;
    if (!userId) {
      return res
        .status(400)
        .json({ message: "userId is required in request body" });
    }

    const currentAdminId = req.user._id?.toString() || req.user.id;
    if (userId === currentAdminId) {
      return res.status(400).json({
        message: "Action denied: You cannot delete your own account.",
      });
    }

    const user = await User.findById(userId);
    if (!user) {
      return res.status(404).json({ message: "User not found" });
    }

    await Session.deleteMany({ userId });

    if (user.rootFolderId) {
      const folder = await Folder.findById(user.rootFolderId);

      if (folder) {
        const folderObjectId = folder._id;

        const targetFolder = await Folder.findById(folderObjectId)
          .lean()
          .select("userId");

        if (!targetFolder)
          return res.status(404).json({ message: "Folder doesnt exist" });

        if (!targetFolder.userId.equals(userId)) {
          return res
            .status(403)
            .json({ message: "You are not authorized to delete this folder" });
        }

        const { folderIds, fileIds } = await getFolderContentsRecursive(
          folderObjectId,
          userId,
        );

        for (const file of fileIds) {
          try {
            const filePath = `${STORAGE_PATH}/${file._id}${file.fileExtension}`;
            await rm(filePath, { force: true, recursive: true });
          } catch (err) {
            console.warn(err);
            return res.status(500).json({
              message:
                "Error occured while deleting files from folder deletion",
            });
          }
        }

        const extractedFileIds = fileIds.map((file) => file._id);
        await Promise.all([
          File.deleteMany({ _id: { $in: extractedFileIds } }),
          Folder.deleteMany({ _id: { $in: folderIds } }),
        ]);
      }
    }

    await user.deleteOne();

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
    if (req.user.role !== "Admin" && req.user.role !== "Owner") {
      return res
        .status(403)
        .json({ message: "You are not authorized to soft delete users" });
    }

    const { userId } = req.body;
    if (!userId) {
      return res
        .status(400)
        .json({ message: "userId is required in request body" });
    }

    const user = await User.findByIdAndUpdate(
      userId,
      {
        isDeleted: true,
        deletedAt: new Date(),
      },
      { new: true },
    );

    if (!user) {
      return res.status(404).json({ message: "User not found" });
    }

    await Session.deleteMany({ userId });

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

    const { userId } = req.body;
    if (!userId) {
      return res
        .status(400)
        .json({ message: "userId is required in request body" });
    }

    const user = await User.findByIdAndUpdate(
      userId,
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
    const ROLE_HIERARCHY = {
      User: 1,
      Manager: 2,
      Admin: 3,
      Owner: 4,
    };

    const currentUserRole = req.user.role;
    const { userId, newRole } = req.body;
    const targetUser = await User.findById(userId);

    if (
      ROLE_HIERARCHY[currentUserRole] <= 1 ||
      !ROLE_HIERARCHY[currentUserRole]
    ) {
      return res.status(403).json({
        message: "Access denied. Insufficient permissions.",
      });
    }

    if (!ROLE_HIERARCHY[newRole]) {
      return res.status(400).json({ error: "Invalid role specified." });
    }

    if (ROLE_HIERARCHY[newRole] > ROLE_HIERARCHY[currentUserRole]) {
      return res
        .status(403)
        .json({ error: "You cannot assign a role higher than your own." });
    }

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
