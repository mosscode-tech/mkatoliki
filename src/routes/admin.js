import { Router } from "express";
import mongoose from "mongoose";
import { Product } from "../models/Product.js";
import { Category } from "../models/Category.js";
import { Order } from "../models/Order.js";
import { requireAdmin } from "../middleware/auth.js";
import multer from "multer";
import { v2 as cloudinary } from "cloudinary";

export const adminRouter = Router();

// 1. Configure Multer memory storage allocation middleware
const storage = multer.memoryStorage();
const upload = multer({ storage: storage }).single("image");

const editableProductFields = [
  "name",
  "sku",
  "description",
  "price",
  "wholesalePrice",
  "wholesaleMinQty",
  "available",
  "images",
  "variants",
  "categoryIds",
  "tags",
  "attributes",
];

function toSlug(value) {
  return String(value || "")
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function parseOptionalNumber(val) {
  if (val === undefined) return undefined;
  if (val === "" || val === null) return null;
  const num = Number(val);
  return Number.isFinite(num) && num >= 0 ? num : null;
}

function parseMinQty(val, fallback = 12) {
  if (val === undefined || val === null || val === "") return fallback;
  const num = Number(val);
  return !Number.isFinite(num) || num < 1 ? fallback : Math.floor(num);
}

async function ensureCategoriesExist(rawCategories = []) {
  const inputList = Array.isArray(rawCategories)
    ? rawCategories
    : String(rawCategories || "")
        .split(",")
        .map((c) => c.trim())
        .filter(Boolean);

  const categoryIds = [];

  for (const item of inputList) {
    const rawName =
      typeof item === "string"
        ? item.trim()
        : String(item?.name || item?.slug || "").trim();
    if (!rawName) continue;

    const slug = toSlug(rawName);
    if (!slug) continue;

    let existing = await Category.findOne({
      $or: [
        { slug },
        { name: { $regex: `^${escapeRegex(rawName)}$`, $options: "i" } },
      ],
    });

    if (!existing) {
      existing = await Category.create({
        name: rawName,
        slug,
      });
    }

    categoryIds.push(existing.slug);
  }

  return [...new Set(categoryIds)];
}

function sanitizeProductUpdate(body) {
  const update = {};
  for (const field of editableProductFields) {
    if (body[field] !== undefined) update[field] = body[field];
  }

  const rawWholesale =
    body.wholesalePrice !== undefined
      ? body.wholesalePrice
      : body.wholesale_price;
  if (rawWholesale !== undefined) {
    update.wholesalePrice = parseOptionalNumber(rawWholesale);
  }

  const rawMinQty =
    body.wholesaleMinQty !== undefined
      ? body.wholesaleMinQty
      : body.wholesale_min_qty;
  if (rawMinQty !== undefined) {
    update.wholesaleMinQty = parseMinQty(rawMinQty, 12);
  }

  if (update.price !== undefined) update.price = Number(update.price);
  if (typeof update.sku === "string") {
    update.sku = update.sku.trim();
  }
  if (update.currency === undefined) update.currency = "KES";
  return update;
}

adminRouter.get("/analytics", requireAdmin, async (_req, res, next) => {
  try {
    if (mongoose.connection.readyState === 1) {
      const [orders, productCount, categoryCount] = await Promise.all([
        Order.find({}).lean(),
        Product.countDocuments(),
        Category.countDocuments(),
      ]);
      return res.json({
        revenue: orders.reduce(
          (sum, order) => sum + Number(order.totalPrice || 0),
          0,
        ),
        orders: orders.length,
        productCount,
        categoryCount,
      });
    }
    return res.json({
      revenue: 0,
      orders: 0,
      productCount: 0,
      categoryCount: 0,
    });
  } catch (e) {
    return next(e);
  }
});

adminRouter.get("/products", requireAdmin, async (_req, res, next) => {
  try {
    if (mongoose.connection.readyState === 1)
      return res.json(await Product.find({}).lean());
    return res.json([]);
  } catch (e) {
    return next(e);
  }
});

adminRouter.patch(
  "/products/:id",
  requireAdmin,
  upload,
  async (req, res, next) => {
    try {
      cloudinary.config({
        cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
        api_key: process.env.CLOUDINARY_API_KEY,
        api_secret: process.env.CLOUDINARY_API_SECRET,
      });

      const query = mongoose.isValidObjectId(req.params.id)
        ? { _id: req.params.id }
        : { slug: req.params.id };

      const existingProduct = await Product.findOne(query);
      if (!existingProduct) {
        return res.status(404).json({ message: "Product not found" });
      }

      const update = sanitizeProductUpdate(req.body);

      try {
        if (update.categoryIds && typeof update.categoryIds === "string") {
          update.categoryIds = JSON.parse(update.categoryIds);
        }

        if (update.tags && typeof update.tags === "string") {
          update.tags = JSON.parse(update.tags);
        }

        if (update.variants && typeof update.variants === "string") {
          update.variants = JSON.parse(update.variants);
        }

        if (update.attributes && typeof update.attributes === "string") {
          update.attributes = JSON.parse(update.attributes);
        }
      } catch (_e) {
        return res.status(400).json({
          message: "Invalid JSON in request body.",
        });
      }

      if (update.categoryIds !== undefined) {
        update.categoryIds = await ensureCategoriesExist(update.categoryIds);
      }

      if (req.file) {
        const base64Image = `data:${req.file.mimetype};base64,${req.file.buffer.toString("base64")}`;

        const uploadResponse = await cloudinary.uploader.upload(base64Image, {
          folder: "mkatoliki_products",
        });

        update.images = [uploadResponse.secure_url];
      }

      if (req.body.available !== undefined) {
        update.available =
          req.body.available === "true" || req.body.available === true;
      }

      if (update.name && update.name !== existingProduct.name) {
        update.slug = toSlug(update.name);
      }

      const updatedProduct = await Product.findOneAndUpdate(
        query,
        { $set: update },
        {
          new: true,
          runValidators: true,
        },
      ).lean();

      return res.json({
        message: "Product updated successfully",
        product: updatedProduct,
      });
    } catch (e) {
      return next(e);
    }
  },
);
adminRouter.delete("/products/:id", requireAdmin, async (req, res, next) => {
  try {
    const paramId = req.params.id;

    const queryConditions = [{ slug: paramId }, { id: paramId }];

    if (mongoose.isValidObjectId(paramId)) {
      queryConditions.push({ _id: paramId });
    }

    const deletedProduct = await Product.findOneAndDelete({
      $or: queryConditions,
    });

    if (!deletedProduct) {
      return res.status(404).json({
        message: `Product matching reference "${paramId}" not found or already removed.`,
      });
    }

    return res.json({
      message: `Product "${deletedProduct.name}" removed successfully from inventory.`,
    });
  } catch (e) {
    return next(e);
  }
});

adminRouter.post("/products", requireAdmin, upload, async (req, res, next) => {
  try {
    cloudinary.config({
      cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
      api_key: process.env.CLOUDINARY_API_KEY,
      api_secret: process.env.CLOUDINARY_API_SECRET,
    });

    const { name, price, description, available } = req.body;

    if (!name || !price || !description) {
      return res.status(400).json({
        message:
          "Validation Failed: Name, price, and description are required.",
      });
    }

    let imageUrls = [];

    if (req.file) {
      const base64Image = `data:${req.file.mimetype};base64,${req.file.buffer.toString("base64")}`;

      const uploadResponse = await cloudinary.uploader.upload(base64Image, {
        folder: "mkatoliki_products",
      });

      imageUrls.push(uploadResponse.secure_url);
    }

    const slug = toSlug(name);

    const parsedCategories = req.body.categoryIds
      ? typeof req.body.categoryIds === "string"
        ? JSON.parse(req.body.categoryIds)
        : req.body.categoryIds
      : [];

    const resolvedCategoryIds = await ensureCategoriesExist(parsedCategories);

    const parsedTags = req.body.tags
      ? typeof req.body.tags === "string"
        ? JSON.parse(req.body.tags)
        : req.body.tags
      : [];

    const parsedVariants = req.body.variants
      ? typeof req.body.variants === "string"
        ? JSON.parse(req.body.variants)
        : req.body.variants
      : [];

    const parsedAttributes = req.body.attributes
      ? typeof req.body.attributes === "string"
        ? JSON.parse(req.body.attributes)
        : req.body.attributes
      : {};

    const rawWholesale =
      req.body.wholesalePrice !== undefined
        ? req.body.wholesalePrice
        : req.body.wholesale_price;
    const wholesalePrice = parseOptionalNumber(rawWholesale);

    const rawMinQty =
      req.body.wholesaleMinQty !== undefined
        ? req.body.wholesaleMinQty
        : req.body.wholesale_min_qty;
    const wholesaleMinQty = parseMinQty(rawMinQty, 12);

    const newProduct = new Product({
      name,
      slug,
      sku: typeof req.body.sku === "string" ? req.body.sku.trim() : "",
      description,
      price: Number(price),
      wholesalePrice: wholesalePrice ?? null,
      wholesaleMinQty,
      currency: "KES",
      available: available === "true" || available === true,
      images: imageUrls,
      categoryIds: resolvedCategoryIds,
      tags: parsedTags,
      variants: parsedVariants,
      attributes: parsedAttributes,
      popularity: 0,
    });

    await newProduct.save();

    return res.status(201).json({
      message: "Product created successfully!",
      product: newProduct,
    });
  } catch (error) {
    if (error.code === 11000) {
      return res
        .status(400)
        .json({ message: "A product with a similar name already exists." });
    }
    return next(error);
  }
});
