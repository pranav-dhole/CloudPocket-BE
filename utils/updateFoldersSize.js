import { Types } from "mongoose";
import { Folder } from "../models/folderModel.js";

export async function updateFoldersSize(parentId, deltaSize) {
  let currentId = parentId;

  while (currentId) {
    const folderId =
      currentId instanceof Types.ObjectId
        ? currentId
        : new Types.ObjectId(currentId);

    const folder = await Folder.findById(folderId);
    if (!folder) break;

    folder.folderSize = (folder.folderSize ?? 0) + deltaSize;
    await folder.save();

    currentId = folder.parentFolderId;
  }
}
