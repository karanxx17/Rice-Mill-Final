const createError = require("http-errors");
const { Op } = require("sequelize");
const sequelize = require("../config/db");
const {
  GateEntry,
  Vehicle,
  Driver,
  Vendor,
  PurchaseOrder,
  GateEntryPurchaseOrder,
  MaterialMaster,
  PlantMaster,
  WarehouseMaster,
  SalesOrder,
  GateEntrySalesOrder,
  GateEntryMiscItem,
  Customer,
  Loading,
  Purchase,
  Lot,
} = require("../models/index");
const { generateTokenNo } = require("../helpers/helperFunction");

const findActiveTripForVehicle = (vehicleId, options = {}) =>
  GateEntry.findOne({
    where: {
      vehicle_id: Number(vehicleId),
      is_deleted: false,
      gate_status: { [Op.ne]: "exited" },
      ...(options.excludeId ? { id: { [Op.ne]: options.excludeId } } : {}),
    },
    order: [["created_at", "DESC"]],
    ...(options.transaction ? { transaction: options.transaction, lock: options.transaction.LOCK.UPDATE } : {}),
  });

const detailIncludes = [
  {
    model: Vehicle,
    as: "vehicle",
    attributes: ["id", "vehicle_no", "type", "capacity"],
  },
  {
    model: Driver,
    as: "driver",
    attributes: ["id", "name", "mobile", "license_no", "photo_url"],
  },
  {
    model: Vendor,
    as: "vendor",
    attributes: ["id", "vendor_code", "name", "vendor_type"],
  },
  {
    model: Customer,
    as: "customer",
    attributes: ["id", "customer_code", "name"],
  },
  {
    model: PurchaseOrder,
    as: "purchaseOrder",
    attributes: ["id", "po_no", "qty", "rate"],
  },
  {
    model: MaterialMaster,
    as: "material",
    attributes: ["id", "material_code", "name", "category"],
  },
  { model: PlantMaster, as: "plant", attributes: ["id", "plant_code", "name"] },
  {
    model: WarehouseMaster,
    as: "receivedWarehouse",
    attributes: ["id", "warehouse_code", "name"],
  },
  {
    model: SalesOrder,
    as: "salesOrder",
    attributes: [
      "id",
      "so_no",
      "customer_id",
      "material_id",
      "qty",
      "rate",
      "so_status",
    ],
    include: [
      {
        model: Customer,
        as: "customer",
        attributes: ["id", "customer_code", "name"],
      },
      {
        model: MaterialMaster,
        as: "material",
        attributes: ["id", "material_code", "name"],
      },
    ],
  },
  {
    model: GateEntryMiscItem,
    as: "misc_items",
    where: { is_deleted: false },
    required: false,
  },
];

const validateReferences = async ({
  vehicle_id,
  driver_id,
  vendor_id,
  material_id,
  po_id,
  so_id,
  customer_id,
  entry_type = "purchase",
}) => {
  // =====================================================
  // VEHICLE + DRIVER
  // =====================================================

  const [vehicle, driver] = await Promise.all([
    Vehicle.findOne({
      where: {
        id: vehicle_id,
        is_deleted: false,
      },
    }),

    Driver.findOne({
      where: {
        id: driver_id,
        is_deleted: false,
      },
    }),
  ]);

  if (!vehicle) {
    throw createError(400, "Invalid vehicle_id");
  }

  if (!driver) {
    throw createError(400, "Invalid driver_id");
  }

  let vendor = null;
  let material = null;
  let po = null;
  let salesOrder = null;

  // =====================================================
  // PURCHASE ENTRY
  // =====================================================

  if (entry_type === "purchase") {
    // Vendor is still required
    if (!vendor_id) {
      throw createError(400, "vendor_id is required for a purchase entry");
    }

    // Validate vendor
    vendor = await Vendor.findOne({
      where: {
        id: vendor_id,
        is_deleted: false,
      },
    });

    if (!vendor) {
      throw createError(400, "Invalid vendor_id");
    }

    /*
      IMPORTANT:

      DO NOT require material_id here.

      Purchase entries now support:

      purchase_orders: [
        {
          po_id: 10,
          materials: [
            {
              material_id: 2,
              qty: 4456
            }
          ]
        }

      ]

      Each material will be validated later inside
      generateToken().
    */

    // ===================================================
    // LEGACY SINGLE PO SUPPORT
    // ===================================================

    if (po_id) {
      po = await PurchaseOrder.findOne({
        where: {
          id: po_id,
          is_deleted: false,
        },
      });

      if (!po) {
        throw createError(400, "Invalid po_id");
      }
      if (po.approval_status === "closed") throw createError(409, "This Purchase Order is closed");

      // Make sure PO belongs to selected vendor
      if (Number(po.vendor_id) !== Number(vendor_id)) {
        throw createError(400, "po_id does not belong to the given vendor_id");
      }
    }

    // Do NOT validate material_id here.
    // Material validation happens from purchase_orders.
  }

  // =====================================================
  // SALES ENTRY
  // =====================================================
  else if (entry_type === "sales") {
    if (!so_id) {
      throw createError(
        400,
        "so_id is required for a sales (outbound loading) entry",
      );
    }

    // Find Sales Order
    salesOrder = await SalesOrder.findOne({
      where: {
        id: so_id,
        is_deleted: false,
      },
    });

    if (!salesOrder) {
      throw createError(400, "Invalid so_id");
    }

    // Make sure SO is still available
    if (["dispatched", "closed", "cancelled"].includes(salesOrder.so_status)) {
      throw createError(
        400,
        `Sales Order ${salesOrder.so_no} is already '${salesOrder.so_status}' and cannot be assigned to a new gate entry`,
      );
    }

    // Sales material comes directly from Sales Order
    if (!salesOrder.material_id) {
      throw createError(400, "Sales Order does not have a material_id");
    }

    material = await MaterialMaster.findOne({
      where: {
        id: salesOrder.material_id,
        is_deleted: false,
      },
    });

    if (!material) {
      throw createError(400, "The Sales Order's material could not be found");
    }
  }

  // =====================================================
  // OTHER ENTRY
  // =====================================================
  else if (entry_type === "other") {
    // Vendor is optional
    if (vendor_id) {
      vendor = await Vendor.findOne({
        where: {
          id: vendor_id,
          is_deleted: false,
        },
      });

      if (!vendor) {
        throw createError(400, "Invalid vendor_id");
      }
    }

    // Material is optional for "other"
    if (material_id) {
      material = await MaterialMaster.findOne({
        where: {
          id: material_id,
          is_deleted: false,
        },
      });

      if (!material) {
        throw createError(400, "Invalid material_id");
      }
    }

    // PO is optional
    if (po_id) {
      po = await PurchaseOrder.findOne({
        where: {
          id: po_id,
          is_deleted: false,
        },
      });

      if (!po) {
        throw createError(400, "Invalid po_id");
      }
      if (po.approval_status === "closed") throw createError(409, "This Purchase Order is closed");
    }
  }

  // =====================================================
  // RETURN
  // =====================================================

  return {
    vehicle,
    driver,
    vendor,
    material,
    po,
    salesOrder,
  };
};

module.exports = {
getAvailableVehicles: async (req, res, next) => {
  try {
    const activeEntries = await GateEntry.findAll({
      where: { is_deleted: false, gate_status: { [Op.ne]: "exited" } },
      attributes: ["vehicle_id"],
      group: ["vehicle_id"],
    });
    const activeVehicleIds = activeEntries.map((entry) => Number(entry.vehicle_id)).filter(Boolean);
    const where = { is_deleted: false };
    if (activeVehicleIds.length) where.id = { [Op.notIn]: activeVehicleIds };
    const vehicles = await Vehicle.findAll({ where, order: [["vehicle_no", "ASC"]] });
    res.status(200).json({ success: true, data: vehicles });
  } catch (err) {
    next(err);
  }
},

getAll: async (req, res, next) => {
  try {
    const {
      status,
      entry_type,
      vendor_id,
      vehicle_id,
      material_id,
      plant_id,
      from,
      to,
      page = 1,
      limit = 20,
    } = req.query;

    // ============================================================
    // WHERE CONDITIONS
    // ============================================================

    const where = {
      is_deleted: false,
    };

    if (status) {
      where.gate_status = status;
    }

    if (entry_type) {
      where.entry_type = entry_type;
    }

    if (vendor_id) {
      where.vendor_id = vendor_id;
    }

    if (vehicle_id) {
      where.vehicle_id = vehicle_id;
    }

    if (material_id) {
      where.material_id = material_id;
    }

    if (plant_id) {
      where.plant_id = plant_id;
    }

    // ============================================================
    // DATE FILTER
    // ============================================================

    if (from || to) {
      where.entry_time = {};

      if (from) {
        const fromDate = new Date(from);

        if (isNaN(fromDate.getTime())) {
          throw createError(400, "Invalid from date");
        }

        where.entry_time[Op.gte] = fromDate;
      }

      if (to) {
        const toDate = new Date(to);

        if (isNaN(toDate.getTime())) {
          throw createError(400, "Invalid to date");
        }

        // Include complete day when only YYYY-MM-DD is supplied
        if (/^\d{4}-\d{2}-\d{2}$/.test(to)) {
          toDate.setHours(23, 59, 59, 999);
        }

        where.entry_time[Op.lte] = toDate;
      }
    }

    // ============================================================
    // PAGINATION
    // ============================================================

    const pageNumber = Math.max(Number(page) || 1, 1);
    const pageLimit = Math.max(Number(limit) || 20, 1);

    const offset = (pageNumber - 1) * pageLimit;

    // ============================================================
    // GET GATE ENTRIES
    // ============================================================

    const { rows, count } = await GateEntry.findAndCountAll({
      where,

      include: [
        // ========================================================
        // EXISTING GATE ENTRY DETAILS
        // ========================================================

        ...(detailIncludes || []),

        // ========================================================
        // PURCHASE ORDER RELATIONS
        // ========================================================

        {
          model: GateEntryPurchaseOrder,
          as: "purchaseOrders",
          required: false,
          where: {
            is_deleted: false,
          },

          // If you have associations from
          // GateEntryPurchaseOrder -> PurchaseOrder,
          // you can add the PurchaseOrder include here.
        },

        // ========================================================
        // SALES ORDER RELATIONS
        // ========================================================

        {
          model: GateEntrySalesOrder,
          as: "sales_orders",
          required: false,

          where: {
            is_deleted: false,
          },

          include: [
            {
              model: SalesOrder,
              as: "sales_order",
              required: false,
            },
          ],
        },
      ],

      order: [
        ["entry_time", "DESC"],
      ],

      limit: pageLimit,

      offset,

      distinct: true,
    });

    // ============================================================
    // FORMAT RESPONSE
    // ============================================================

    const data = rows.map((gateEntry) => {
      const item = gateEntry.toJSON();

      // ----------------------------------------------------------
      // PURCHASE ORDERS
      // ----------------------------------------------------------

      const purchaseOrders =
        item.purchaseOrders || [];

      // ----------------------------------------------------------
      // SALES ORDERS
      // ----------------------------------------------------------

      const salesOrders =
        item.sales_orders || [];

      // ----------------------------------------------------------
      // FORMAT SALES ORDER DATA
      // ----------------------------------------------------------

      const formattedSalesOrders =
  salesOrders.map((salesEntry) => {
    // Get the sales order and its items
    const salesOrder = salesEntry.sales_order || {};
    let soItems = salesOrder.items || [];
    
    // Parse items if string
    if (typeof soItems === "string") {
      try {
        soItems = JSON.parse(soItems);
      } catch (e) {
        soItems = [];
      }
    }
    
    // Find this material in the items
    const soItem = Array.isArray(soItems) 
      ? soItems.find(i => Number(i.material_id) === Number(salesEntry.material_id))
      : null;
    
    // Calculate remaining quantity from the items JSON
    const orderedQty = soItem ? Number(soItem.qty || salesEntry.qty) : Number(salesEntry.qty);
    const dispatchedQty = soItem ? Number(soItem.dispatched_qty || 0) : 0;
    const remainingQty = orderedQty - dispatchedQty;
    
    return {
      id: salesEntry.id,
      gate_entry_id: salesEntry.gate_entry_id,
      so_id: salesEntry.so_id,
      material_id: salesEntry.material_id,
      qty: salesEntry.qty,
      ordered_qty: orderedQty,
      dispatched_qty: dispatchedQty,
      remaining_qty: Math.max(remainingQty, 0),
      created_by: salesEntry.created_by,
      updated_by: salesEntry.updated_by,
      is_deleted: salesEntry.is_deleted,
      plant_id: salesEntry.plant_id,
      createdAt: salesEntry.createdAt,
      updatedAt: salesEntry.updatedAt,
      sales_order: salesEntry.sales_order || null,
    };
  });

      // ----------------------------------------------------------
      // FINAL RESPONSE
      // ----------------------------------------------------------

      return {
        ...item,

        // Purchase entries
        purchase_orders:
          purchaseOrders,

        // Sales entries
        sales_orders:
          formattedSalesOrders,

        // Remove Sequelize association names
        purchaseOrders:
          undefined,
      };
    });

    // ============================================================
    // RESPONSE
    // ============================================================

    return res.status(200).json({
      success: true,

      data,

      pagination: {
        total: count,
        page: pageNumber,
        limit: pageLimit,
        totalPages: Math.ceil(
          count / pageLimit
        ),
      },
    });

  } catch (err) {
    next(err);
  }
},

getById: async (req, res, next) => {
  try {
    const entry = await GateEntry.findOne({
      where: { id: req.params.id, is_deleted: false },
      include: [
        // Vehicle
        {
          model: Vehicle,
          as: "vehicle",
          attributes: ["id", "vehicle_no", "type", "capacity"],
        },
        // Driver
        {
          model: Driver,
          as: "driver",
          attributes: ["id", "name", "mobile", "license_no", "photo_url"],
        },
        // Vendor
        {
          model: Vendor,
          as: "vendor",
          attributes: ["id", "vendor_code", "name", "vendor_type"],
        },
        // Customer
        {
          model: Customer,
          as: "customer",
          attributes: ["id", "customer_code", "name"],
        },
        // Plant
        {
          model: PlantMaster,
          as: "plant",
          attributes: ["id", "plant_code", "name"],
        },
        // Sales Order Relations - CRITICAL: Include the sales_order with items
        {
          model: GateEntrySalesOrder,
          as: "sales_orders",
          required: false,
          where: {
            is_deleted: false,
          },
          include: [
            {
              model: SalesOrder,
              as: "sales_order",
              required: false,
              include: [
                {
                  model: Customer,
                  as: "customer",
                  attributes: ["id", "customer_code", "name"],
                },
                {
                  model: MaterialMaster,
                  as: "material",
                  attributes: ["id", "material_code", "name"],
                },
              ]
            },
            {
              model: MaterialMaster,
              as: "material",
              attributes: ["id", "material_code", "name"],
            }
          ],
        },
        // Purchase Order Relations
        {
          model: GateEntryPurchaseOrder,
          as: "purchaseOrders",
          required: false,
          where: {
            is_deleted: false,
          },
          include: [
            {
              model: PurchaseOrder,
              as: "purchaseOrder",
              required: false,
            },
            {
              model: MaterialMaster,
              as: "material",
              attributes: ["id", "material_code", "name"],
            }
          ],
        },
      ],
    });
    
    if (!entry) throw createError(404, "Gate entry not found");
    
    // Convert to JSON
    const item = entry.toJSON();
    
    // ============================================================
    // FORMAT SALES ORDERS WITH PROPER REMAINING QUANTITIES
    // ============================================================
    
    const salesOrders = item.sales_orders || [];
    const formattedSalesOrders = salesOrders.map((salesEntry) => {
      // Get the full sales order data
      const salesOrder = salesEntry.sales_order || {};
      
      // IMPORTANT: Get items from the sales order (not the junction table)
      let soItems = salesOrder.items || [];
      
      // Parse items if they're stored as JSON string
      if (typeof soItems === "string") {
        try {
          soItems = JSON.parse(soItems);
        } catch (e) {
          soItems = [];
        }
      }
      
      // Ensure soItems is an array
      if (!Array.isArray(soItems)) {
        soItems = [];
      }
      
      // Find the specific material in the items array
      const soItem = soItems.find(
        (i) => Number(i.material_id) === Number(salesEntry.material_id)
      );
      
      // Calculate quantities from the sales order items
      const orderedQty = soItem ? Number(soItem.qty || 0) : Number(salesEntry.qty || 0);
      const dispatchedQty = soItem ? Number(soItem.dispatched_qty || 0) : 0;
      const remainingQty = orderedQty - dispatchedQty;
      
      // Log for debugging
      console.log(`Material ${salesEntry.material_id}: ordered=${orderedQty}, dispatched=${dispatchedQty}, remaining=${remainingQty}`);
      
      return {
        id: salesEntry.id,
        gate_entry_id: salesEntry.gate_entry_id,
        so_id: salesEntry.so_id,
        material_id: salesEntry.material_id,
        qty: salesEntry.qty,
        ordered_qty: orderedQty,
        dispatched_qty: dispatchedQty,
        remaining_qty: Math.max(remainingQty, 0),
        created_by: salesEntry.created_by,
        updated_by: salesEntry.updated_by,
        is_deleted: salesEntry.is_deleted,
        plant_id: salesEntry.plant_id,
        createdAt: salesEntry.createdAt,
        updatedAt: salesEntry.updatedAt,
        // Include the full sales order with items for reference
        sales_order: {
          ...salesOrder,
          items: soItems,
        },
        material: salesEntry.material || null,
      };
    });
    
    // ============================================================
    // FORMAT PURCHASE ORDERS
    // ============================================================
    
    const purchaseOrders = item.purchaseOrders || [];
    const formattedPurchaseOrders = purchaseOrders.map((poEntry) => {
      // Get the full purchase order data
      const purchaseOrder = poEntry.purchaseOrder || {};
      
      // Get items from the purchase order
      let poItems = purchaseOrder.items || [];
      
      if (typeof poItems === "string") {
        try {
          poItems = JSON.parse(poItems);
        } catch (e) {
          poItems = [];
        }
      }
      
      if (!Array.isArray(poItems)) {
        poItems = [];
      }
      
      // Find the specific material in the items array
      const poItem = poItems.find(
        (i) => Number(i.material_id) === Number(poEntry.material_id)
      );
      
      const orderedQty = poItem ? Number(poItem.qty || 0) : Number(poEntry.qty || 0);
      const receivedQty = poItem ? Number(poItem.received_qty || 0) : 0;
      const remainingQty = orderedQty - receivedQty;
      
      return {
        id: poEntry.id,
        gate_entry_id: poEntry.gate_entry_id,
        po_id: poEntry.po_id,
        material_id: poEntry.material_id,
        qty: poEntry.qty,
        ordered_qty: orderedQty,
        received_qty: receivedQty,
        remaining_qty: Math.max(remainingQty, 0),
        created_by: poEntry.created_by,
        updated_by: poEntry.updated_by,
        is_deleted: poEntry.is_deleted,
        plant_id: poEntry.plant_id,
        createdAt: poEntry.createdAt,
        updatedAt: poEntry.updatedAt,
        purchase_order: {
          ...purchaseOrder,
          items: poItems,
        },
        material: poEntry.material || null,
      };
    });
    
    // ============================================================
    // RESPONSE
    // ============================================================
    
    res.status(200).json({
      success: true,
      data: {
        ...item,
        sales_orders: formattedSalesOrders,
        purchase_orders: formattedPurchaseOrders,
        purchaseOrders: undefined,
      },
    });
  } catch (err) {
    next(err);
  }
},

  create: async (req, res, next) => {
    try {
      const {
        vehicle_id,
        driver_id,
        vendor_id,
        po_id,
        material_id,
        so_id,
        challan_no,
        expected_qty,
        driver_photo_url,
        plant_id,
        entry_type = "purchase",
        remarks,
      } = req.body;

      if (!["purchase", "other", "sales"].includes(entry_type)) {
        throw createError(
          400,
          "entry_type must be 'purchase', 'other' or 'sales'",
        );
      }
      if (!vehicle_id || !driver_id) {
        throw createError(400, "vehicle_id and driver_id are required");
      }

      const activeTrip = await findActiveTripForVehicle(vehicle_id);
      if (activeTrip) {
        throw createError(409, `Vehicle is already inside the mill on token ${activeTrip.token_no}; it can be assigned again after check-out.`);
      }
      if (entry_type === "purchase" && (!vendor_id || !material_id)) {
        throw createError(
          400,
          "vendor_id and material_id are required for a purchase entry",
        );
      }
      if (entry_type === "sales" && !so_id) {
        throw createError(
          400,
          "so_id is required for a sales (outbound loading) entry",
        );
      }

      const { vehicle, material, salesOrder } = await validateReferences({
        vehicle_id,
        driver_id,
        vendor_id,
        material_id,
        po_id,
        so_id,
        entry_type,
      });

      const token_no = await generateTokenNo(vehicle.vehicle_no);

      const entry = await GateEntry.create({
        token_no,
        vehicle_id,
        driver_id,
        entry_type,
        vendor_id: vendor_id || null,
        po_id: po_id || null,
        so_id: entry_type === "sales" ? so_id : null,
        // For "sales", material_id is always derived from the Sales Order —
        // never taken from the request body.
        material_id:
          entry_type === "sales"
            ? salesOrder
              ? salesOrder.material_id
              : null
            : material_id || null,
        challan_no,
        expected_qty,
        remarks,
        driver_photo_url,
        entry_time: new Date(),
        gate_status: "waiting_token",
        plant_id: plant_id || (req.user ? req.user.plant_id : null),
        created_by: req.user ? req.user.id : null,
      });

      const created = await GateEntry.findByPk(entry.id, {
        include: detailIncludes,
      });
      res
        .status(201)
        .json({ success: true, msg: "Gate entry created", data: created });
    } catch (err) {
      next(err);
    }
  },

  update: async (req, res, next) => {
    try {
      const entry = await GateEntry.findOne({
        where: { id: req.params.id, is_deleted: false },
      });
      if (!entry) throw createError(404, "Gate entry not found");

      const {
        vehicle_id,
        driver_id,
        vendor_id,
        po_id,
        material_id,
        so_id,
        challan_no,
        expected_qty,
        driver_photo_url,
        plant_id,
        gate_status,
        entry_type,
        remarks,
      } = req.body;

      await validateReferences({
        vehicle_id: vehicle_id || entry.vehicle_id,
        driver_id: driver_id || entry.driver_id,
        vendor_id: vendor_id || entry.vendor_id,
        material_id: material_id || entry.material_id,
        po_id: po_id !== undefined ? po_id : entry.po_id,
        so_id: so_id !== undefined ? so_id : entry.so_id,
        entry_type: entry_type || entry.entry_type,
      });

      const updates = {
        vehicle_id,
        driver_id,
        vendor_id,
        po_id,
        material_id,
        so_id,
        challan_no,
        expected_qty,
        driver_photo_url,
        plant_id,
        gate_status,
        entry_type,
        remarks,
      };
      Object.keys(updates).forEach(
        (key) => updates[key] === undefined && delete updates[key],
      );
      updates.updated_by = req.user ? req.user.id : null;

      await entry.update(updates);

      const updated = await GateEntry.findByPk(entry.id, {
        include: detailIncludes,
      });
      res
        .status(200)
        .json({ success: true, msg: "Gate entry updated", data: updated });
    } catch (err) {
      next(err);
    }
  },

  delete: async (req, res, next) => {
    try {
      const entry = await GateEntry.findOne({
        where: { id: req.params.id, is_deleted: false },
      });
      if (!entry) throw createError(404, "Gate entry not found");

      await entry.update({
        is_deleted: true,
        updated_by: req.user ? req.user.id : null,
      });
      res.status(200).json({ success: true, msg: "Gate entry deleted" });
    } catch (err) {
      next(err);
    }
  },

  checkIn: async (req, res, next) => {
    try {
      const { id } = req.body;
      if (!id) throw createError(400, "id is required");

      const entry = await GateEntry.findOne({
        where: { id, is_deleted: false },
      });
      if (!entry) throw createError(404, "Gate entry not found");

      // Order of the gate flow:  token  ->  Admin attaches PO / SO / Empty-Misc
      // details  ->  Check-in.  A truck can only be checked in once its details
      // are attached (that leaves it at "waiting_token" with an entry_type).
      if (entry.gate_status === "pending_details" || entry.entry_type === "pending") {
        throw createError(
          400,
          "Attach the Purchase Order / Sales Order / Empty-Misc details to this vehicle first (Admin > Gate Entry) — only then can it be checked in.",
        );
      }
      if (entry.gate_status !== "waiting_token") {
        throw createError(
          400,
          `Cannot check in a gate entry with status '${entry.gate_status}'`,
        );
      }

      // Check-in is what routes the truck into its first queue, based on the
      // entry type Admin attached: Purchase -> Sampling, Empty/Misc & Sales -> Weighment.
      const nextStatus = entry.entry_type === "purchase" ? "waiting_sampling" : "waiting_weighment";
      await entry.update({
        gate_status: nextStatus,
        updated_by: req.user ? req.user.id : null,
      });

      const updated = await GateEntry.findByPk(entry.id, {
        include: detailIncludes,
      });
      res.status(200).json({
        success: true,
        msg: entry.entry_type === "purchase"
          ? "Vehicle checked in — moved to the Sampling queue."
          : "Vehicle checked in — moved to the Weighment queue.",
        data: updated,
      });
    } catch (err) {
      next(err);
    }
  },

  sendToWarehouse: async (req, res, next) => {
    try {
      const { id, warehouse_id, remarks } = req.body;
      if (!id) throw createError(400, "id is required");

      const entry = await GateEntry.findOne({
        where: { id, is_deleted: false },
      });
      if (!entry) throw createError(404, "Gate entry not found");

      if (entry.entry_type !== "other") {
        throw createError(
          400,
          "Only empty/miscellaneous (entry_type = 'other') gate entries can be sent to warehouse directly",
        );
      }
      if (!["waiting_weighment", "in_process"].includes(entry.gate_status)) {
        throw createError(
          400,
          `Cannot send a gate entry with status '${entry.gate_status}' to warehouse; it must be 'waiting_weighment' or 'in_process'`,
        );
      }

      const updates = {
        gate_status: "waiting_second_weighment",
        updated_by: req.user ? req.user.id : null,
      };
      if (warehouse_id) updates.received_warehouse_id = warehouse_id;
      if (remarks) updates.remarks = remarks;

      await entry.update(updates);

      const updated = await GateEntry.findByPk(entry.id, {
        include: detailIncludes,
      });
      res
        .status(200)
        .json({ success: true, msg: "Truck sent to warehouse", data: updated });
    } catch (err) {
      next(err);
    }
  },

  checkOut: async (req, res, next) => {
    try {
      const { id } = req.body;
      if (!id) throw createError(400, "id is required");

      const entry = await GateEntry.findOne({
        where: { id, is_deleted: false },
      });
      if (!entry) throw createError(404, "Gate entry not found");

      if (entry.gate_status === "exited") {
        throw createError(400, "This gate entry has already exited");
      }
      if (entry.gate_status === "waiting_token") {
        throw createError(
          400,
          "Vehicle has not been checked in yet; cannot check out",
        );
      }
      if (entry.gate_status !== "parked") {
        throw createError(
          400,
          `Cannot check out a vehicle with status '${entry.gate_status}'; complete unloading/loading and record its second weighment first.`,
        );
      }

      await entry.update({
        gate_status: "exited",
        exit_time: new Date(),
        updated_by: req.user ? req.user.id : null,
      });

      const updated = await GateEntry.findByPk(entry.id, {
        include: detailIncludes,
      });
      res
        .status(200)
        .json({ success: true, msg: "Vehicle checked out", data: updated });
    } catch (err) {
      next(err);
    }
  },

// ============================================================
// GENERATE TOKEN (Gate side — Module 1)
// ============================================================
// Stripped down on purpose: the Gate now only ever captures Vehicle,
// Driver and (optionally) the Driver Photo, then prints a token. It does
// NOT know or care about Entry Type / PO / SO / Challan / Expected Qty
// any more — those are decided afterwards by Admin (Admin > Gate Entry,
// see `attachDetails` below), which is what actually starts the
// truck's journey (moves it to gate_status "waiting_token" so it can be
// checked in). Until Admin attaches those details, the entry just sits
// at gate_status "pending_details" — and cannot be checked in.
generateToken: async (req, res, next) => {
  let transaction;
  try {
    const { vehicle_id, driver_id, driver_photo_url, plant_id } =
      req.body || {};

    if (!vehicle_id) {
      throw createError(400, "vehicle_id is required");
    }
    if (!driver_id) {
      throw createError(400, "driver_id is required");
    }

    transaction = await sequelize.transaction();
    const vehicle = await Vehicle.findOne({
      where: { id: vehicle_id, is_deleted: false },
      transaction,
      lock: transaction.LOCK.UPDATE,
    });
    if (!vehicle) {
      throw createError(400, `Invalid vehicle_id: ${vehicle_id}`);
    }

    const vehicleNo =
      vehicle.vehicle_no ||
      vehicle.vehicle_number ||
      vehicle.registration_no ||
      vehicle.reg_no;

    if (!vehicleNo) {
      throw createError(
        400,
        `Vehicle ${vehicle_id} does not have a vehicle number`
      );
    }

    const activeTrip = await findActiveTripForVehicle(vehicle_id, { transaction });
    if (activeTrip) {
      throw createError(409, `Vehicle is already inside the mill on token ${activeTrip.token_no}; it can be assigned again after check-out.`);
    }

    const driver = await Driver.findOne({
      where: { id: driver_id, is_deleted: false },
      transaction,
    });
    if (!driver) {
      throw createError(400, `Invalid driver_id: ${driver_id}`);
    }

    const resolvedPlantId = plant_id || (req.user ? req.user.plant_id : null);
    const token_no = await generateTokenNo(vehicleNo);

    const gateEntry = await GateEntry.create({
      token_no,
      vehicle_id,
      driver_id,
      driver_photo_url: driver_photo_url || null,
      entry_type: "pending",
      gate_status: "pending_details",
      plant_id: resolvedPlantId,
      entry_time: new Date(),
      created_by: req.user ? req.user.id : null,
    }, { transaction });

    const createdGateEntry = await GateEntry.findByPk(gateEntry.id, {
      include: [
        {
          model: Vehicle,
          as: "vehicle",
          attributes: ["id", "vehicle_no", "type", "capacity"],
        },
        {
          model: Driver,
          as: "driver",
          attributes: ["id", "name", "mobile", "license_no", "photo_url"],
        },
      ],
      transaction,
    });

    await transaction.commit();
    transaction = null;

    return res.status(201).json({
      success: true,
      msg: "Token generated — Admin will now attach the Purchase / Sales Order / Empty-Misc details to this vehicle; it can be checked in after that.",
      token_no,
      data: createdGateEntry,
    });
  } catch (err) {
    if (transaction) await transaction.rollback();
    next(err);
  }
},

// ============================================================
// ATTACH DETAILS (Admin side — Admin > Gate Entry tab)
// ============================================================
// Takes an already-tokened gate entry (created above, still sitting at
// gate_status "pending_details", NOT yet checked in) and attaches the
// Entry Type, PO/SO + materials, Challan No. and Expected Qty (or the
// Empty/Misc items). On success the entry moves to gate_status
// "waiting_token" — attached and ready to be CHECKED IN at the Gate. The
// check-in (see `checkIn`) is what then routes it into Sampling / Weighment.
attachDetails: async (req, res, next) => {
  const t = await sequelize.transaction();

  try {
    const {
      gate_entry_id,
      vendor_id,
      customer_id,
      challan_no,
      expected_qty,
      remarks,
      entry_type,

      // Purchase Orders
      purchase_orders = [],

      // Sales Orders
      sales_orders = [],

      // "other" (empty/misc) trucks — what arrived & where it was stored,
      // e.g. [{ item_name, qty, unit, storage_location }]
      misc_items = [],
    } = req.body || {};

    // ============================================================
    // 1. BASIC VALIDATION
    // ============================================================

    if (!gate_entry_id) {
      throw createError(400, "gate_entry_id is required");
    }

    if (!entry_type) {
      throw createError(400, "entry_type is required");
    }

    if (!["purchase", "other", "sales"].includes(entry_type)) {
      throw createError(
        400,
        "entry_type must be 'purchase', 'other' or 'sales'"
      );
    }

    // ============================================================
    // 1b. FIND THE PENDING GATE ENTRY (created at the Gate)
    // ============================================================

    const pendingEntry = await GateEntry.findOne({
      where: { id: gate_entry_id, is_deleted: false },
      transaction: t,
      lock: t.LOCK.UPDATE,
    });

    if (!pendingEntry) {
      throw createError(400, `Gate entry ${gate_entry_id} not found`);
    }

    // Details are attached BEFORE check-in, so the entry must still be a fresh
    // token: "pending_details" (or a token from before this order that is still
    // unclassified at "waiting_token"). Anything further along is already attached.
    const isFreshToken =
      pendingEntry.gate_status === "pending_details" ||
      (pendingEntry.gate_status === "waiting_token" && pendingEntry.entry_type === "pending");
    if (!isFreshToken) {
      throw createError(
        400,
        `Gate entry ${gate_entry_id} is not waiting for details (status '${pendingEntry.gate_status}') — details can only be attached to a new token, before the vehicle is checked in`
      );
    }

    const vehicle_id = pendingEntry.vehicle_id;
    const driver_id = pendingEntry.driver_id;

    // ============================================================
    // 2. PURCHASE VALIDATION
    // ============================================================

    if (entry_type === "purchase") {
      if (!Array.isArray(purchase_orders) || purchase_orders.length === 0) {
        throw createError(
          400,
          "purchase_orders is required and must contain at least one Purchase Order"
        );
      }

      if (!vendor_id) {
        throw createError(400, "vendor_id is required for a purchase entry");
      }
    }

    // ============================================================
    // 3. SALES VALIDATION
    // ============================================================

    if (entry_type === "sales") {
      if (!Array.isArray(sales_orders) || sales_orders.length === 0) {
        throw createError(
          400,
          "sales_orders is required and must contain at least one Sales Order"
        );
      }

      if (!customer_id) {
        throw createError(400, "customer_id is required for a sales entry");
      }
    }

    // ============================================================
    // 3b. MISC ITEMS VALIDATION (entry_type = "other")
    // ============================================================
    // Not mandatory — some "other" trucks (e.g. an empty truck just
    // passing through) carry nothing at all — but if items are listed,
    // each one needs at least a name and a quantity so the log is useful.

    let validatedMiscItems = [];
    if (entry_type === "other" && Array.isArray(misc_items) && misc_items.length > 0) {
      validatedMiscItems = misc_items.map((item, idx) => {
        const item_name = (item.item_name || "").trim();
        const qty = Number(item.qty);

        if (!item_name) {
          throw createError(400, `misc_items[${idx}]: item_name is required`);
        }
        if (!Number.isFinite(qty) || qty <= 0) {
          throw createError(400, `misc_items[${idx}]: qty must be greater than 0`);
        }

        return {
          item_name,
          qty,
          unit: (item.unit || "nos").trim() || "nos",
          storage_location: item.storage_location ? String(item.storage_location).trim() : null,
          remarks: item.remarks || null,
        };
      });
    }

    // ============================================================
    // 4. RESOLVE PLANT
    // ============================================================

    const resolvedPlantId =
      pendingEntry.plant_id || (req.user ? req.user.plant_id : null);

    // ============================================================
    // 6. VALIDATE SALES ORDERS
    // ============================================================

    const validatedSalesOrders = [];

    if (entry_type === "sales") {
      const activeSalesEntries = await GateEntry.findAll({
        where: {
          is_deleted: false,
          entry_type: "sales",
          gate_status: { [Op.notIn]: ["exited", "parked", "rejected"] },
          id: { [Op.ne]: pendingEntry.id },
        },
        attributes: ["id"],
        transaction: t,
      });
      const activeSalesEntryIds = activeSalesEntries.map((entry) => Number(entry.id));

      for (const soItem of sales_orders) {
        const { so_id, materials } = soItem || {};

        // --------------------------------------------------------
        // SO ID
        // --------------------------------------------------------

        if (!so_id) {
          throw createError(400, "so_id is required for every sales order");
        }

        // --------------------------------------------------------
        // MATERIALS
        // --------------------------------------------------------

        if (!Array.isArray(materials) || materials.length === 0) {
          throw createError(
            400,
            `materials are required for Sales Order ${so_id}`
          );
        }

        // --------------------------------------------------------
        // FIND SALES ORDER WITH LOCK
        // --------------------------------------------------------

        const salesOrder = await SalesOrder.findOne({
          where: {
            id: so_id,
            is_deleted: false,
          },
          transaction: t,
          lock: t.LOCK.UPDATE,
        });

        if (!salesOrder) {
          throw createError(400, `Sales Order ${so_id} not found`);
        }

        // --------------------------------------------------------
        // CUSTOMER VALIDATION
        // --------------------------------------------------------

        if (
          customer_id &&
          Number(salesOrder.customer_id) !== Number(customer_id)
        ) {
          throw createError(
            400,
            `Sales Order ${so_id} does not belong to customer ${customer_id}`
          );
        }

        // --------------------------------------------------------
        // APPROVAL VALIDATION
        // --------------------------------------------------------

        if (salesOrder.approval_status !== "approved") {
          throw createError(400, `Sales Order ${so_id} is not approved`);
        }

        // --------------------------------------------------------
        // STATUS VALIDATION
        // --------------------------------------------------------

        if (["cancelled", "closed", "dispatched"].includes(salesOrder.so_status)) {
          throw createError(
            400,
            `Sales Order ${so_id} is ${salesOrder.so_status}`
          );
        }

        // --------------------------------------------------------
        // GET ITEMS FROM JSON
        // --------------------------------------------------------

        let soItems = salesOrder.items || [];

        if (typeof soItems === "string") {
          try {
            soItems = JSON.parse(soItems);
          } catch (error) {
            throw createError(
              400,
              `Invalid items JSON in Sales Order ${so_id}`
            );
          }
        }

        if (!Array.isArray(soItems)) {
          throw createError(
            400,
            `Invalid items data in Sales Order ${so_id}`
          );
        }

        if (soItems.length === 0) {
          throw createError(
            400,
            `Sales Order ${so_id} has no materials assigned. Please check the Sales Order configuration.`
          );
        }

        // --------------------------------------------------------
        // VALIDATE REQUESTED MATERIALS
        // --------------------------------------------------------

        const requestedMaterialIds = new Set();
        const validatedMaterials = [];

        for (const materialItem of materials) {
          const { material_id, qty } = materialItem || {};

          // ------------------------------------------------------
          // MATERIAL ID
          // ------------------------------------------------------

          if (!material_id) {
            throw createError(
              400,
              `material_id is required for Sales Order ${so_id}`
            );
          }

          const materialKey = Number(material_id);

          // ------------------------------------------------------
          // DUPLICATE MATERIAL
          // ------------------------------------------------------

          if (requestedMaterialIds.has(materialKey)) {
            throw createError(
              400,
              `Duplicate material ${material_id} in Sales Order ${so_id}`
            );
          }

          requestedMaterialIds.add(materialKey);

          // ------------------------------------------------------
          // REQUESTED QTY
          // ------------------------------------------------------

          const requestedQty = Number(qty);

          if (!Number.isFinite(requestedQty) || requestedQty <= 0) {
            throw createError(
              400,
              `qty must be greater than 0 for Sales Order ${so_id}, material ${material_id}`
            );
          }

          // ------------------------------------------------------
          // FIND MATERIAL INSIDE JSON ITEMS
          // ------------------------------------------------------

          const soMaterial = soItems.find(
            (item) => Number(item.material_id) === Number(material_id)
          );

          if (!soMaterial) {
            throw createError(
              400,
              `Sales Order ${so_id} does not contain material ${material_id}`
            );
          }

          // ------------------------------------------------------
          // ORDERED QTY
          // ------------------------------------------------------

          if (["closed", "cancelled", "dispatched"].includes(soMaterial.so_status)) {
            throw createError(400, `Sales Order ${so_id}, material ${material_id} is ${soMaterial.so_status}`);
          }
          const orderedQty = Number(soMaterial.qty || 0);

          if (!Number.isFinite(orderedQty) || orderedQty <= 0) {
            throw createError(
              400,
              `Invalid ordered quantity for Sales Order ${so_id}, material ${material_id}`
            );
          }

          // ------------------------------------------------------
          // DISPATCHED QTY
          // ------------------------------------------------------

          const dispatchedQty = Number(soMaterial.dispatched_qty || 0);

          // ------------------------------------------------------
          // REMAINING QTY
          // ------------------------------------------------------

          const remainingQty = orderedQty - dispatchedQty;

          if (remainingQty <= 0) {
            throw createError(
              400,
              `Sales Order ${so_id}, material ${material_id} has no remaining quantity (${remainingQty} remaining)`
            );
          }

          // ------------------------------------------------------
          // CHECK REQUESTED QTY DOESN'T EXCEED REMAINING
          // ------------------------------------------------------

          if (requestedQty > remainingQty) {
            throw createError(
              400,
              `Requested quantity ${requestedQty} exceeds remaining quantity ${remainingQty} for Sales Order ${so_id}, material ${material_id}`
            );
          }

          // Existing assignments to other trucks inside the mill reserve
          // order quantity until those trucks load it. Ignore the portion
          // already loaded on that trip because it is reflected in SO
          // dispatched_qty.
          let reservedElsewhere = 0;
          if (activeSalesEntryIds.length) {
            const assignments = await GateEntrySalesOrder.findAll({
              where: {
                so_id: salesOrder.id,
                material_id: materialKey,
                gate_entry_id: { [Op.in]: activeSalesEntryIds },
                is_deleted: false,
              },
              attributes: ["gate_entry_id", "qty"],
              transaction: t,
            });
            const assignedByEntry = new Map();
            assignments.forEach((assignment) => {
              const entryId = Number(assignment.gate_entry_id);
              assignedByEntry.set(entryId, (assignedByEntry.get(entryId) || 0) + Number(assignment.qty || 0));
            });
            const activeLoadings = await Loading.findAll({
              where: {
                so_id: salesOrder.id,
                gate_entry_id: { [Op.in]: activeSalesEntryIds },
                is_deleted: false,
              },
              attributes: ["gate_entry_id", "items"],
              transaction: t,
            });
            const loadedByEntry = new Map();
            activeLoadings.forEach((loading) => {
              let lines = loading.items || [];
              if (typeof lines === "string") {
                try { lines = JSON.parse(lines); } catch { lines = []; }
              }
              (Array.isArray(lines) ? lines : []).forEach((line) => {
                if (Number(line.so_id || salesOrder.id) !== Number(salesOrder.id) || Number(line.material_id) !== materialKey) return;
                const entryId = Number(loading.gate_entry_id);
                loadedByEntry.set(entryId, (loadedByEntry.get(entryId) || 0) + Number(line.qty || 0));
              });
            });
            assignedByEntry.forEach((assigned, entryId) => {
              reservedElsewhere += Math.max(0, assigned - (loadedByEntry.get(entryId) || 0));
            });
          }
          const unreservedQty = Math.max(0, remainingQty - reservedElsewhere);
          if (requestedQty > unreservedQty) {
            throw createError(
              400,
              `Requested quantity ${requestedQty} exceeds unreserved quantity ${unreservedQty} for Sales Order ${so_id}, material ${material_id}`
            );
          }

          // ------------------------------------------------------
          // SAVE VALIDATED MATERIAL
          // ------------------------------------------------------

          validatedMaterials.push({
            so_id: salesOrder.id,
            material_id: Number(soMaterial.material_id),
            qty: requestedQty,
            rate: Number(soMaterial.rate || 0),
            ordered_qty: orderedQty,
            dispatched_qty: dispatchedQty,
            remaining_qty: remainingQty,
            salesOrder,
          });
        }

        // --------------------------------------------------------
        // SAVE VALIDATED SO
        // --------------------------------------------------------

        validatedSalesOrders.push({
          so_id: salesOrder.id,
          so_no: salesOrder.so_no,
          customer_id: salesOrder.customer_id,
          materials: validatedMaterials,
          salesOrder,
        });
      }
    }

    // ============================================================
    // 7. VALIDATE PURCHASE ORDERS
    // ============================================================

    const validatedPurchaseOrders = [];

    if (entry_type === "purchase") {
      // Validate vendor exists
      const vendor = await Vendor.findOne({
        where: {
          id: vendor_id,
          is_deleted: false,
        },
        transaction: t,
      });

      if (!vendor) {
        throw createError(400, `Invalid vendor_id: ${vendor_id}`);
      }

      for (const poItem of purchase_orders) {
        const { po_id, materials } = poItem || {};

        // --------------------------------------------------------
        // PO ID
        // --------------------------------------------------------

        if (!po_id) {
          throw createError(400, "po_id is required for every purchase order");
        }

        // --------------------------------------------------------
        // MATERIALS
        // --------------------------------------------------------

        if (!Array.isArray(materials) || materials.length === 0) {
          throw createError(
            400,
            `materials are required for Purchase Order ${po_id}`
          );
        }

        // --------------------------------------------------------
        // FIND PURCHASE ORDER WITH LOCK
        // --------------------------------------------------------

        const purchaseOrder = await PurchaseOrder.findOne({
          where: {
            id: po_id,
            is_deleted: false,
          },
          transaction: t,
          lock: t.LOCK.UPDATE,
        });

        if (!purchaseOrder) {
          throw createError(400, `Purchase Order ${po_id} not found`);
        }

        if (purchaseOrder.approval_status !== "approved") {
          throw createError(400, `Purchase Order ${purchaseOrder.po_no || po_id} is ${purchaseOrder.approval_status}; only approved orders can be attached`);
        }

        // --------------------------------------------------------
        // VENDOR VALIDATION
        // --------------------------------------------------------

        if (Number(purchaseOrder.vendor_id) !== Number(vendor_id)) {
          throw createError(
            400,
            `Purchase Order ${po_id} does not belong to vendor ${vendor_id}`
          );
        }

        // --------------------------------------------------------
        // GET ITEMS FROM JSON
        // --------------------------------------------------------

        let poItems = purchaseOrder.items || [];

        if (typeof poItems === "string") {
          try {
            poItems = JSON.parse(poItems);
          } catch (error) {
            throw createError(
              400,
              `Invalid items JSON in Purchase Order ${po_id}`
            );
          }
        }

        if (!Array.isArray(poItems)) {
          throw createError(
            400,
            `Invalid items data in Purchase Order ${po_id}`
          );
        }

        if (poItems.length === 0) {
          throw createError(
            400,
            `Purchase Order ${po_id} has no materials assigned. Please check the Purchase Order configuration.`
          );
        }

        // --------------------------------------------------------
        // VALIDATE REQUESTED MATERIALS
        // --------------------------------------------------------

        const requestedMaterialIds = new Set();
        const validatedPOMaterials = [];

        for (const materialItem of materials) {
          const { material_id, qty } = materialItem || {};

          // ------------------------------------------------------
          // MATERIAL ID
          // ------------------------------------------------------

          if (!material_id) {
            throw createError(
              400,
              `material_id is required for Purchase Order ${po_id}`
            );
          }

          const materialKey = Number(material_id);

          // ------------------------------------------------------
          // DUPLICATE MATERIAL
          // ------------------------------------------------------

          if (requestedMaterialIds.has(materialKey)) {
            throw createError(
              400,
              `Duplicate material ${material_id} in Purchase Order ${po_id}`
            );
          }

          requestedMaterialIds.add(materialKey);

          // ------------------------------------------------------
          // REQUESTED QTY
          // ------------------------------------------------------

          const requestedQty = Number(qty);

          if (!Number.isFinite(requestedQty) || requestedQty <= 0) {
            throw createError(
              400,
              `qty must be greater than 0 for Purchase Order ${po_id}, material ${material_id}`
            );
          }

          // ------------------------------------------------------
          // FIND MATERIAL INSIDE JSON ITEMS
          // ------------------------------------------------------

          const poMaterial = poItems.find(
            (item) => Number(item.material_id) === Number(material_id)
          );

          if (!poMaterial) {
            throw createError(
              400,
              `Purchase Order ${po_id} does not contain material ${material_id}`
            );
          }

          // ------------------------------------------------------
          // ORDERED QTY
          // ------------------------------------------------------

          const orderedQty = Number(poMaterial.qty || 0);

          if (!Number.isFinite(orderedQty) || orderedQty <= 0) {
            throw createError(
              400,
              `Invalid ordered quantity for Purchase Order ${po_id}, material ${material_id}`
            );
          }

          // ------------------------------------------------------
          // RECEIVED QTY
          // ------------------------------------------------------

          let receivedQty;
          if (poMaterial.received_qty !== undefined && poMaterial.received_qty !== null) {
            receivedQty = Number(poMaterial.received_qty || 0);
          } else {
            // Older PO rows predate per-item received_qty. Reconstruct their
            // completed receipts from accepted + rejected unloading bags.
            const priorPurchases = await Purchase.findAll({
              where: { po_id: purchaseOrder.id, is_deleted: false },
              attributes: ["id"],
              include: [{
                model: GateEntry,
                as: "gateEntry",
                attributes: ["id"],
                where: { is_deleted: false, gate_status: "exited" },
                required: true,
              }],
              transaction: t,
            });
            const priorLots = priorPurchases.length
              ? await Lot.findAll({
                  where: {
                    purchase_id: { [Op.in]: priorPurchases.map((row) => row.id) },
                    material_id: materialKey,
                    unloading_status: "completed",
                    is_deleted: false,
                  },
                  attributes: ["qty", "rejected_qty"],
                  transaction: t,
                })
              : [];
            receivedQty = priorLots.reduce(
              (sum, lot) => sum + Number(lot.qty || 0) + Number(lot.rejected_qty || 0),
              0,
            );
          }

          const activeGateEntries = await GateEntry.findAll({
            where: {
              is_deleted: false,
              gate_status: { [Op.notIn]: ["exited", "parked"] },
              id: { [Op.ne]: pendingEntry.id },
            },
            attributes: ["id"],
            transaction: t,
          });
          const activeGateEntryIds = activeGateEntries.map((entry) => Number(entry.id));
          const activeReservations = activeGateEntryIds.length
            ? await GateEntryPurchaseOrder.findAll({
                where: {
                  gate_entry_id: { [Op.in]: activeGateEntryIds },
                  po_id: purchaseOrder.id,
                  material_id: materialKey,
                  is_deleted: false,
                },
                attributes: ["qty"],
                transaction: t,
              })
            : [];
          const reservedElsewhere = activeReservations.reduce((sum, row) => sum + Number(row.qty || 0), 0);

          // ------------------------------------------------------
          // REMAINING QTY
          // ------------------------------------------------------

          const remainingQty = orderedQty - receivedQty - reservedElsewhere;

          if (remainingQty <= 0) {
            throw createError(
              400,
              `Purchase Order ${po_id}, material ${material_id} has no remaining quantity (${remainingQty} remaining)`
            );
          }

          // ------------------------------------------------------
          // CHECK REQUESTED QTY
          // ------------------------------------------------------

          if (requestedQty > remainingQty) {
            throw createError(
              400,
              `Requested quantity ${requestedQty} exceeds remaining quantity ${remainingQty} for Purchase Order ${po_id}, material ${material_id}`
            );
          }

          // ------------------------------------------------------
          // SAVE VALIDATED MATERIAL
          // ------------------------------------------------------

          validatedPOMaterials.push({
            po_id: purchaseOrder.id,
            material_id: Number(poMaterial.material_id),
            qty: requestedQty,
            rate: Number(poMaterial.rate || 0),
            ordered_qty: orderedQty,
            received_qty: receivedQty,
            remaining_qty: remainingQty,
            purchaseOrder,
          });
        }

        // --------------------------------------------------------
        // SAVE VALIDATED PO
        // --------------------------------------------------------

        validatedPurchaseOrders.push({
          po_id: purchaseOrder.id,
          po_no: purchaseOrder.po_no,
          vendor_id: purchaseOrder.vendor_id,
          materials: validatedPOMaterials,
          purchaseOrder,
        });
      }
    }

    // ============================================================
    // 8. CALCULATE TOTAL EXPECTED QTY
    // ============================================================

    let calculatedTotalQty = 0;

    if (entry_type === "sales") {
      calculatedTotalQty = validatedSalesOrders.reduce((total, so) => {
        return (
          total +
          so.materials.reduce(
            (materialTotal, material) =>
              materialTotal + Number(material.qty || 0),
            0
          )
        );
      }, 0);
    } else if (entry_type === "purchase") {
      calculatedTotalQty = validatedPurchaseOrders.reduce((total, po) => {
        return (
          total +
          po.materials.reduce(
            (materialTotal, material) =>
              materialTotal + Number(material.qty || 0),
            0
          )
        );
      }, 0);
    }

    // ============================================================
    // 9. VALIDATE EXPECTED QTY
    // ============================================================
    // Only purchase/sales have materials to cross-check the total
    // against — an "other" (empty/misc) entry has no PO/SO lines, so
    // expected_qty there is just whatever Admin types in, same as before.

    if (
      entry_type !== "other" &&
      expected_qty !== undefined &&
      expected_qty !== null
    ) {
      const expectedQtyNum = Number(expected_qty);

      if (!Number.isFinite(expectedQtyNum) || expectedQtyNum <= 0) {
        throw createError(400, "expected_qty must be greater than 0");
      }

      if (Math.abs(expectedQtyNum - calculatedTotalQty) > 0.01) {
        throw createError(
          400,
          `expected_qty ${expectedQtyNum} does not match total quantity ${calculatedTotalQty}`
        );
      }
    }

    // ============================================================
    // 11. ATTACH DETAILS ONTO THE EXISTING TOKEN
    // ============================================================
    // The token was already generated at the Gate — we only update the row
    // here, we never create a new one. The truck is NOT checked in yet: it now
    // waits at "waiting_token" (details attached, ready for check-in), and it is
    // the Gate's Check-in that routes it into Sampling / Weighment.

    const nextStatus = "waiting_token";

    const gateEntryUpdates = {
      vendor_id: entry_type === "purchase" ? vendor_id || null : null,
      customer_id: entry_type === "sales" ? customer_id || null : null,
      challan_no: challan_no || null,
      expected_qty:
        expected_qty !== undefined && expected_qty !== null
          ? Number(expected_qty)
          : entry_type === "sales"
          ? calculatedTotalQty
          : null,
      remarks: remarks || null,
      plant_id: resolvedPlantId,
      entry_type,
      so_id: null,
      material_id: null,
      gate_status: nextStatus,
      updated_by: req.user ? req.user.id : null,
    };

    await pendingEntry.update(gateEntryUpdates, { transaction: t });

    const gateEntry = pendingEntry;

    // ============================================================
    // 11b. CREATE MISC ITEM RECORDS (entry_type = "other" only)
    // ============================================================

    if (entry_type === "other" && validatedMiscItems.length > 0) {
      await GateEntryMiscItem.bulkCreate(
        validatedMiscItems.map((item) => ({
          gate_entry_id: gateEntry.id,
          item_name: item.item_name,
          qty: item.qty,
          unit: item.unit,
          storage_location: item.storage_location,
          remarks: item.remarks,
          created_by: req.user ? req.user.id : null,
        })),
        { transaction: t }
      );
    }

    // ============================================================
    // 12. CREATE SALES ORDER RELATION RECORDS
    // ============================================================

    if (entry_type === "sales") {
      const salesOrderRows = [];

      for (const soItem of validatedSalesOrders) {
        for (const material of soItem.materials) {
          salesOrderRows.push({
            gate_entry_id: gateEntry.id,
            so_id: material.so_id,
            material_id: material.material_id,
            qty: material.qty,
            plant_id: resolvedPlantId,
            created_by: req.user ? req.user.id : null,
            updated_by: null,
            is_deleted: false,
          });
        }
      }

      if (salesOrderRows.length > 0) {
        await GateEntrySalesOrder.bulkCreate(salesOrderRows, {
          transaction: t,
        });
      }
    }

    // ============================================================
    // 13. CREATE PURCHASE ORDER RELATION RECORDS
    // ============================================================

    if (entry_type === "purchase") {
      const purchaseOrderRows = [];

      for (const poItem of validatedPurchaseOrders) {
        for (const material of poItem.materials) {
          purchaseOrderRows.push({
            gate_entry_id: gateEntry.id,
            po_id: material.po_id,
            material_id: material.material_id,
            qty: material.qty,
            plant_id: resolvedPlantId,
            created_by: req.user ? req.user.id : null,
            updated_by: null,
            is_deleted: false,
          });
        }
      }

      if (purchaseOrderRows.length > 0) {
        await GateEntryPurchaseOrder.bulkCreate(purchaseOrderRows, {
          transaction: t,
        });
      }
    }

    // ============================================================
    // 14. COMMIT TRANSACTION
    // ============================================================

    await t.commit();

    // ============================================================
    // 15. GET CREATED GATE ENTRY - FIXED ALIASES
    // ============================================================

    const createdGateEntry = await GateEntry.findByPk(gateEntry.id, {
      include: [
        {
          model: GateEntrySalesOrder,
          as: "sales_orders", // This matches the association alias
          required: false,
          include: [
            {
              model: SalesOrder,
              as: "sales_order", // This matches the association alias
              required: false,
            },
            {
              model: MaterialMaster,
              as: "material", // This matches the association alias
              attributes: ["id", "material_code", "name"],
            },
          ],
        },
        {
          model: GateEntryPurchaseOrder,
          as: "purchaseOrders", // ✅ FIXED: Changed from "purchase_orders" to "purchaseOrders" to match association
          required: false,
          include: [
            {
              model: PurchaseOrder,
              as: "purchaseOrder", // ✅ FIXED: Changed from "purchase_order" to "purchaseOrder" to match association
              required: false,
            },
            {
              model: MaterialMaster,
              as: "material", // This matches the association alias
              attributes: ["id", "material_code", "name"],
            },
          ],
        },
        {
          model: Vehicle,
          as: "vehicle",
          attributes: ["id", "vehicle_no", "type", "capacity"],
        },
        {
          model: Driver,
          as: "driver",
          attributes: ["id", "name", "mobile", "license_no", "photo_url"],
        },
        {
          model: Vendor,
          as: "vendor",
          attributes: ["id", "vendor_code", "name", "vendor_type"],
        },
        {
          model: PlantMaster,
          as: "plant",
          attributes: ["id", "plant_code", "name"],
        },
        {
          model: GateEntryMiscItem,
          as: "misc_items",
          required: false,
          where: { is_deleted: false },
        },
      ],
    });

    // ============================================================
    // 16. FORMAT RESPONSE WITH MATERIAL DETAILS
    // ============================================================

    let materialDetails = [];

    if (entry_type === "sales") {
      for (const soItem of validatedSalesOrders) {
        for (const material of soItem.materials) {
          materialDetails.push({
            so_id: material.so_id,
            so_no: soItem.so_no,
            material_id: material.material_id,
            requested_qty: material.qty,
            ordered_qty: material.ordered_qty,
            already_dispatched: material.dispatched_qty,
            remaining_before: material.remaining_qty,
            remaining_after: material.remaining_qty - material.qty,
            is_fully_loaded: (material.remaining_qty - material.qty) <= 0,
          });
        }
      }
    } else if (entry_type === "purchase") {
      for (const poItem of validatedPurchaseOrders) {
        for (const material of poItem.materials) {
          materialDetails.push({
            po_id: material.po_id,
            po_no: poItem.po_no,
            material_id: material.material_id,
            requested_qty: material.qty,
            ordered_qty: material.ordered_qty,
            already_received: material.received_qty,
            remaining_before: material.remaining_qty,
            remaining_after: material.remaining_qty - material.qty,
            is_fully_received: (material.remaining_qty - material.qty) <= 0,
          });
        }
      }
    }

    // ============================================================
    // 17. RESPONSE
    // ============================================================

    return res.status(200).json({
      success: true,
      msg:
        entry_type === "sales"
          ? "Sales Order(s) attached — the vehicle is ready to be checked in at the Gate"
          : entry_type === "purchase"
          ? "Purchase Order(s) attached — the vehicle is ready to be checked in at the Gate"
          : validatedMiscItems.length > 0
          ? "Details attached and items logged — the vehicle is ready to be checked in at the Gate"
          : "Details attached — the vehicle is ready to be checked in at the Gate",
      token_no: createdGateEntry.token_no,
      data: createdGateEntry,
      material_details: materialDetails,
      total_qty: calculatedTotalQty,
    });
  } catch (err) {
    // ============================================================
    // ROLLBACK
    // ============================================================

    try {
      if (!t.finished) {
        await t.rollback();
      }
    } catch (rollbackError) {
      console.error("Transaction rollback error:", rollbackError);
    }

    console.error("ATTACH GATE ENTRY DETAILS ERROR:", err);

    next(err);
  }
},

// ============================================================
// GET MISC ITEMS (Admin/Warehouse — "what/how much/where" log)
// ============================================================
// Flat list of everything logged against "other" (empty/misc) trucks —
// deliberately not part of the Inventory/Lot system, just a simple record
// of what arrived and where it was stored, newest first.
getMiscItems: async (req, res, next) => {
  try {
    const { gate_entry_id } = req.query;

    const where = { is_deleted: false };
    if (gate_entry_id) where.gate_entry_id = gate_entry_id;

    const items = await GateEntryMiscItem.findAll({
      where,
      include: [
        {
          model: GateEntry,
          as: "gate_entry",
          attributes: ["id", "token_no", "entry_time", "challan_no"],
          include: [
            {
              model: Vehicle,
              as: "vehicle",
              attributes: ["id", "vehicle_no"],
            },
            {
              model: Driver,
              as: "driver",
              attributes: ["id", "name"],
            },
          ],
        },
      ],
      order: [["created_at", "DESC"]],
    });

    res.status(200).json({ success: true, data: items });
  } catch (err) {
    next(err);
  }
},

  uploadPhoto: async (req, res, next) => {
    try {
      if (!req.file)
        throw createError(
          400,
          "No photo file received (field name must be 'photo')",
        );
      const url = `/uploads/${req.file.filename}`;
      res
        .status(201)
        .json({ success: true, msg: "Photo uploaded", data: { url } });
    } catch (err) {
      next(err);
    }
  },
};