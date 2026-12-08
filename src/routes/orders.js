import { Router } from "express";
import { body, validationResult } from "express-validator";
import mongoose from "mongoose";
import { Order } from "../models/Order.js";
import { Product } from "../models/Product.js";

export const ordersRouter = Router();

const DEFAULT_WHOLESALE_MIN_QTY = 12;

function toNumber(val, fallback = 0) {
  const num = Number(val);
  return Number.isFinite(num) ? num : fallback;
}

function getWholesalePrice(product) {
  return toNumber(
    product?.wholesalePrice ?? product?.wholesale_price ?? product?.bulkPrice,
    0,
  );
}

function getWholesaleMinQty(product) {
  return Math.max(
    1,
    Math.floor(
      toNumber(
        product?.wholesaleMinQty ??
          product?.wholesale_min_qty ??
          DEFAULT_WHOLESALE_MIN_QTY,
        DEFAULT_WHOLESALE_MIN_QTY,
      ),
    ),
  );
}

function resolveItemPricing(dbProduct, requestedItem) {
  const quantity = Math.max(1, Math.floor(toNumber(requestedItem.quantity, 1)));

  if (!dbProduct) {
    const fallbackPrice = Math.max(0, toNumber(requestedItem.price, 0));
    const lineTotal = fallbackPrice * quantity;
    return {
      unitPrice: fallbackPrice,
      retailUnitPrice: fallbackPrice,
      wholesaleUnitPrice: null,
      wholesaleMinQty: DEFAULT_WHOLESALE_MIN_QTY,
      wholesaleApplied: false,
      lineTotal,
      lineSavings: 0,
    };
  }

  const retailPrice = Math.max(0, toNumber(dbProduct.price, 0));
  const rawWholesale = getWholesalePrice(dbProduct);
  const minQty = getWholesaleMinQty(dbProduct);

  const hasWholesale =
    rawWholesale > 0 && retailPrice > 0 && rawWholesale < retailPrice;
  const wholesaleApplied = hasWholesale && quantity >= minQty;
  const unitPrice = wholesaleApplied ? rawWholesale : retailPrice;
  const lineTotal = unitPrice * quantity;
  const lineSavings = wholesaleApplied
    ? Math.max(0, retailPrice * quantity - lineTotal)
    : 0;

  return {
    unitPrice,
    retailUnitPrice: retailPrice,
    wholesaleUnitPrice: hasWholesale ? rawWholesale : null,
    wholesaleMinQty: minQty,
    wholesaleApplied,
    lineTotal,
    lineSavings,
  };
}

function makeReference() {
  return (
    "MK-" +
    new Date().toISOString().slice(0, 10).replaceAll("-", "") +
    "-" +
    Math.random().toString(36).slice(2, 7).toUpperCase()
  );
}

ordersRouter.post(
  "/",
  [
    body("items").isArray({ min: 1 }),
    body("items.*.name").isString().trim().notEmpty(),
    body("items.*.price").isFloat({ min: 0 }),
    body("items.*.quantity").isInt({ min: 1 }),
    body("contactInfo.email").optional().isEmail().normalizeEmail(),
  ],
  async (req, res, next) => {
    try {
      const errors = validationResult(req);
      if (!errors.isEmpty()) {
        return res.status(400).json({ errors: errors.array() });
      }

      const productMap = new Map();

      if (mongoose.connection.readyState === 1) {
        const ids = [];
        const slugs = [];
        const names = [];

        for (const item of req.body.items) {
          const candidateId = item.productId || item._id || item.id;
          if (candidateId && mongoose.isValidObjectId(candidateId)) {
            ids.push(new mongoose.Types.ObjectId(candidateId));
          }
          if (item.slug) slugs.push(String(item.slug).trim());
          if (item.name) names.push(String(item.name).trim());
        }

        const orConditions = [];
        if (ids.length) orConditions.push({ _id: { $in: ids } });
        if (slugs.length) orConditions.push({ slug: { $in: slugs } });
        if (names.length) orConditions.push({ name: { $in: names } });

        if (orConditions.length > 0) {
          const matchedProducts = await Product.find({
            $or: orConditions,
          }).lean();

          for (const prod of matchedProducts) {
            if (prod._id) productMap.set(String(prod._id), prod);
            if (prod.slug) productMap.set(String(prod.slug), prod);
            if (prod.name) productMap.set(String(prod.name).toLowerCase(), prod);
          }
        }
      }

      let totalSavings = 0;

      const normalizedItems = req.body.items.map((item) => {
        const candidateId = item.productId || item._id || item.id;
        const dbProduct =
          (candidateId && productMap.get(String(candidateId))) ||
          (item.slug && productMap.get(String(item.slug))) ||
          (item.name && productMap.get(String(item.name).toLowerCase())) ||
          null;

        const pricing = resolveItemPricing(dbProduct, item);
        totalSavings += pricing.lineSavings;

        const resolvedProductId = String(
          dbProduct?._id ||
            item.productId ||
            item._id ||
            item.id ||
            item.slug ||
            item.name,
        );

        return {
          productId: resolvedProductId,
          variantSku: item.variantSku || item.sku || undefined,
          name: dbProduct?.name || item.name,
          quantity: Math.max(1, Math.floor(toNumber(item.quantity, 1))),
          price: pricing.unitPrice,
          retailPrice: pricing.retailUnitPrice,
          wholesalePrice: pricing.wholesaleUnitPrice,
          wholesaleMinQty: pricing.wholesaleMinQty,
          wholesaleApplied: pricing.wholesaleApplied,
          lineTotal: pricing.lineTotal,
          lineSavings: pricing.lineSavings,
        };
      });

      const totalPrice = normalizedItems.reduce(
        (sum, item) => sum + Number(item.lineTotal || 0),
        0,
      );

      const order = {
        reference: makeReference(),
        userId: req.body.userId || undefined,
        items: normalizedItems,
        totalPrice,
        totalSavings,
        currency: req.body.currency || "KES",
        contactInfo: req.body.contactInfo || {},
        status: "pending",
        paymentMethod: req.body.paymentMethod || "WhatsApp",
        paymentStatus: "awaiting_confirmation",
      };

      if (mongoose.connection.readyState === 1) {
        return res.status(201).json(await Order.create(order));
      }

      return res.status(201).json(order);
    } catch (e) {
      return next(e);
    }
  },
);