const { sql } = require('../config/db');

const getPaginatedData = async (req, res, tableName, orderColumn) => {
    try {
        const page = parseInt(req.query.page) || 1;
        const limit = parseInt(req.query.limit) || 10;
        const offset = (page - 1) * limit;

        const pool = req.db;
        if (!pool) {
            return res.status(500).json({ message: 'Database connection failed' });
        }

        const countResult = await pool.request().query(`SELECT COUNT(*) as total FROM [${tableName}]`);
        const totalRows = countResult.recordset[0].total;
        const totalPages = Math.ceil(totalRows / limit);

        const sortBy = req.query.sortBy ? req.query.sortBy.replace(/[^a-zA-Z0-9_]/g, '') : null;
        const sortOrder = req.query.sortOrder && req.query.sortOrder.toLowerCase() === 'desc' ? 'DESC' : 'ASC';
        const finalOrder = sortBy ? `${sortBy} ${sortOrder}` : orderColumn;

        const result = await pool.request()
            .input('offset', sql.Int, offset)
            .input('limit', sql.Int, limit)
            .query(`
                SELECT * 
                FROM [${tableName}] 
                ORDER BY ${finalOrder} 
                OFFSET @offset ROWS FETCH NEXT @limit ROWS ONLY
            `);

        res.json({
            message: 'Data fetched successfully',
            pagination: { page, limit, totalRows, totalPages },
            data: result.recordset
        });
    } catch (err) {
        console.error(`Error in ${tableName} controller:`, err);
        res.status(500).json({ message: 'Server Error', error: err.message });
    }
};

const obatJoinClause = `
            FROM FAR_PRODUK P
            LEFT JOIN Far_Obat O ON P.ElementDetailKey = O.ElementDetailKey
            LEFT JOIN Far_Pabrik PB ON O.KDPAB = PB.KDPAB
            LEFT JOIN Far_TYPECRITERIA G ON O.GOLOBAT_ID = G.TYPE_OBAT_ID
            LEFT JOIN Far_Stok_Current S ON P.ElementDetailKey = S.itemID`;

exports.getPenjamin = async (req, res) => {
    try {
        const pool = req.db;
        if (!pool) {
            return res.status(500).json({ message: 'Database connection failed' });
        }

        const result = await pool.request().query(`
            SELECT
                FP.PenjaminKey,
                LTRIM(RTRIM(FP.Description)) AS Description,
                ISNULL(M.Markup, 1) AS Markup,
                M.Markup2,
                M.Tuslah,
                M.Tuslah_Racikan
            FROM FAR_PENJAMIN FP
            OUTER APPLY (
                SELECT TOP 1 FM.Markup, FM.Markup2, FM.Tuslah, FM.Tuslah_Racikan
                FROM FAR_MARKUP FM
                WHERE FM.PenjaminKey = FP.PenjaminKey
                ORDER BY CASE WHEN FM.Gol_Obat = 0 THEN 0 ELSE 1 END, FM.Gol_Obat ASC
            ) M
            WHERE (FP.gcrecord = 0 OR FP.gcrecord = 'False' OR FP.gcrecord IS NULL)
              AND (FP.IsBerlaku = 1 OR FP.IsBerlaku IS NULL)
            ORDER BY FP.PenjaminKey ASC
        `);

        res.json({
            message: 'Data fetched successfully',
            data: result.recordset
        });
    } catch (err) {
        console.error('Error fetching FAR_PENJAMIN:', err);
        res.status(500).json({ message: 'Server Error', error: err.message });
    }
};

exports.getObat = async (req, res) => {
    try {
        const { namaObat, aktif, pabrik, golongan, penjaminKey, sortBy, sortOrder } = req.query;
        const page = parseInt(req.query.page) || 1;
        const limit = parseInt(req.query.limit) || 10;
        const offset = (page - 1) * limit;

        const pool = req.db;
        if (!pool) {
            return res.status(500).json({ message: 'Database connection failed' });
        }

        let resolvedPenjaminKey = parseInt(penjaminKey, 10);
        if (Number.isNaN(resolvedPenjaminKey)) {
            const defaultPenjamin = await pool.request().query(`
                SELECT TOP 1 PenjaminKey
                FROM FAR_PENJAMIN
                WHERE (gcrecord = 0 OR gcrecord = 'False' OR gcrecord IS NULL)
                  AND (IsBerlaku = 1 OR IsBerlaku IS NULL)
                ORDER BY PenjaminKey ASC
            `);
            resolvedPenjaminKey = defaultPenjamin.recordset[0]?.PenjaminKey ?? 1;
        }

        let filterClause = " WHERE 1=1 AND (P.GCRecord = 0 OR P.GCRecord = 'False' OR P.GCRecord IS NULL)";
        const inputs = {};

        if (namaObat) {
            filterClause += ` AND P.Detail LIKE @namaObat`;
            inputs.namaObat = { type: sql.VarChar, value: `%${namaObat}%` };
        }

        if (aktif) {
            filterClause += ` AND P.Berlaku = @aktif`;
            inputs.aktif = { type: sql.Bit, value: aktif === '1' || aktif === 'true' ? 1 : 0 };
        }

        if (pabrik) {
            filterClause += ` AND PB.NMPAB = @pabrik`;
            inputs.pabrik = { type: sql.VarChar, value: pabrik.trim() };
        }

        if (golongan) {
            filterClause += ` AND G.TYPE_OBAT_NAME = @golongan`;
            inputs.golongan = { type: sql.VarChar, value: golongan.trim() };
        }

        // 1. Get Total Count (same JOINs so filter applies)
        const countRequest = pool.request();
        Object.keys(inputs).forEach(key => {
            countRequest.input(key, inputs[key].type, inputs[key].value);
        });
        const countResult = await countRequest.query(`
            SELECT COUNT(*) as total
            ${obatJoinClause}
            ${filterClause}
        `);
        const totalRows = countResult.recordset[0].total;
        const totalPages = Math.ceil(totalRows / limit);

        // 2. Get Data with Pagination + Pabrik (Far_Pabrik.KDPAB) + Golongan (GOLOBAT) + HargaJual (HNA + PPN 11% + Margin)
        const request = pool.request();
        Object.keys(inputs).forEach(key => {
            request.input(key, inputs[key].type, inputs[key].value);
        });
        request.input('penjaminKey', sql.SmallInt, resolvedPenjaminKey);
        request.input('offset', sql.Int, offset);
        request.input('limit', sql.Int, limit);

        let validSortBy = sortBy ? sortBy.replace(/[^a-zA-Z0-9_]/g, '') : null;
        let validSortOrder = sortOrder && sortOrder.toLowerCase() === 'desc' ? 'DESC' : 'ASC';

        let finalOrder = 'LTRIM(P.Detail) ASC, P.KFA_Code ASC';
        if (validSortBy) {
            if (['Detail', 'Pabrik', 'Golongan'].includes(validSortBy)) {
                finalOrder = `LTRIM(${validSortBy === 'Detail' ? 'P.Detail' : validSortBy}) ${validSortOrder}`;
            } else {
                finalOrder = `${validSortBy} ${validSortOrder}`;
            }
        }

        const result = await request.query(`
            SELECT P.*,
                PB.NMPAB AS Pabrik,
                G.TYPE_OBAT_NAME AS Golongan,
                S.stock AS Stok,
                ISNULL(M.Markup, 1) AS Markup,
                COALESCE(PO.DicsPersen, VI.vDiscPc, 0) AS DiskonPersen,
                CASE
                    WHEN ISNULL(P.HNA, 0) > 0 THEN CEILING((P.HNA / CASE WHEN ISNULL(P.factor_3, 0) > 0 THEN P.factor_3 ELSE 1 END) * 1.11 * ISNULL(M.Markup, 1))
                    ELSE 0
                END AS HargaJual
            ${obatJoinClause}
            OUTER APPLY (
                SELECT TOP 1 FM.Markup
                FROM FAR_MARKUP FM
                WHERE FM.PenjaminKey = @penjaminKey
                  AND (FM.Gol_Obat = ISNULL(O.GOLOBAT_ID, 0) OR FM.Gol_Obat = 0)
                ORDER BY CASE WHEN FM.Gol_Obat = ISNULL(O.GOLOBAT_ID, 0) THEN 0 ELSE 1 END
            ) M
            OUTER APPLY (
                SELECT TOP 1 PD.DicsPersen
                FROM PODetail PD
                WHERE PD.IDItem = P.ElementDetailKey
                  AND (PD.GCRecord = 0 OR PD.GCRecord = 'False' OR PD.GCRecord IS NULL)
                ORDER BY PD.IDPODetail DESC
            ) PO
            OUTER APPLY (
                SELECT TOP 1 FVI.vDiscPc
                FROM FAR_VENDOR_ITEM FVI
                WHERE FVI.ELEMENTDETAILKEY = P.ElementDetailKey
                ORDER BY FVI.IDVENDOR ASC
            ) VI
            ${filterClause}
            ORDER BY ${finalOrder}
            OFFSET @offset ROWS FETCH NEXT @limit ROWS ONLY
        `);

        res.json({
            message: 'Data fetched successfully',
            penjaminKey: resolvedPenjaminKey,
            pagination: {
                page,
                limit,
                totalRows,
                totalPages
            },
            data: result.recordset
        });
    } catch (err) {
        console.error(err);
        res.status(500).json({ message: 'Server Error', error: err.message });
    }
};
exports.getFarResep = async (req, res) => {
    try {
        const { tanggal, noInvoice, pasien, sortBy, sortOrder } = req.query;
        const page = parseInt(req.query.page) || 1;
        const limit = parseInt(req.query.limit) || 10;
        const offset = (page - 1) * limit;

        const pool = req.db;
        if (!pool) {
            return res.status(500).json({ message: 'Database connection failed' });
        }

        let filterClause = "WHERE 1=1";
        const inputs = {};

        if (tanggal) {
            filterClause += ` AND CONVERT(date, TgInvoice) = @tanggal`;
            inputs.tanggal = { type: sql.Date, value: tanggal };
        }

        if (noInvoice) {
            filterClause += ` AND NoInvoice LIKE @noInvoice`;
            inputs.noInvoice = { type: sql.VarChar, value: `%${noInvoice}%` };
        }

        if (pasien) {
            filterClause += ` AND PasienDesc LIKE @pasien`;
            inputs.pasien = { type: sql.VarChar, value: `%${pasien}%` };
        }

        // 1. Get Total Count
        const countRequest = pool.request();
        Object.keys(inputs).forEach(key => {
            countRequest.input(key, inputs[key].type, inputs[key].value);
        });

        const countResult = await countRequest.query(`
            SELECT COUNT(*) as total 
            FROM FAR_RESEP
            ${filterClause}
        `);
        const totalRows = countResult.recordset[0].total;
        const totalPages = Math.ceil(totalRows / limit);

        // 2. Get Data with Pagination
        const request = pool.request();
        Object.keys(inputs).forEach(key => {
            request.input(key, inputs[key].type, inputs[key].value);
        });
        request.input('offset', sql.Int, offset);
        request.input('limit', sql.Int, limit);

        const validSortBy = sortBy ? sortBy.replace(/[^a-zA-Z0-9_]/g, '') : null;
        const validSortOrder = sortOrder && sortOrder.toLowerCase() === 'desc' ? 'DESC' : 'ASC';
        const finalOrder = validSortBy ? `${validSortBy} ${validSortOrder}` : 'NoInvoice DESC';

        const result = await request.query(`
            SELECT * 
            FROM FAR_RESEP
            ${filterClause}
            ORDER BY ${finalOrder}
            OFFSET @offset ROWS FETCH NEXT @limit ROWS ONLY
        `);

        res.json({
            message: 'Data fetched successfully',
            pagination: { page, limit, totalRows, totalPages },
            data: result.recordset
        });
    } catch (err) {
        console.error(err);
        res.status(500).json({ message: 'Server Error', error: err.message });
    }
};
