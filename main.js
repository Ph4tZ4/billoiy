// Barcode System v4.7 - Safe queue / Scan sidebar / Authorized trigger / lightweight station sheet / L:S formulas - ใช้แทนโค้ดเดิมทั้งไฟล์ (Google Apps Script / V8)
// 1. สำรองโค้ดและชีตเดิมก่อน 2. วางไฟล์นี้แทน 3. Run setupDatabaseSyncTriggers ครั้งเดียว
// 4. Run autoCheckMissingBills เพื่ออัปเดตข้อมูลเก่าทันที (หรือรอ Trigger ทุก 5 นาที)
// ต้อง Run setupDatabaseSyncTriggers ใหม่ เพื่อใช้ installable barcodeOnEdit แทน simple onEdit
// ให้เจ้าของไฟล์หรือบัญชีที่มีสิทธิ์สร้างชีตเป็นผู้ติดตั้ง เพียงบัญชีเดียว
// อัปเกรดเป็น v4.6: บัญชีที่ติดตั้ง Trigger ต้อง Run openScanSidebar จากหน้านี้หนึ่งครั้งเพื่ออนุญาตสิทธิ์แถบด้านข้าง
// อัปเกรดจาก v4.2 ไม่ต้องตั้ง Trigger ใหม่; ชีตเก่าเลือกชีตแล้ว Run repairActiveStationFormulas

var DATA_START_ROW = 3;
var HEADER_ROWS = 2;
var DB_MAX_COLS = 14;
var INDEX_SHEET_NAME = "BillIndex";
var INDEX_CHUNK_SIZE = 1000;
var DB_SHEET = "DataBase";
var FACTORY_SHEET = "รวมโรงงาน";
var FORMULA_COLS = 8; // L:S
var STATION_ROWS = 1000; // ขนาดชีตสถานีใหม่ และจำนวนแถวที่เติมต่อครั้งเมื่อเต็ม (ทั้งไฟล์จำกัด 20 ล้านเซลล์ นับช่องว่างด้วย)
var FORMULA_TEMPLATE_SHEET = "รวมโรงงาน"; // เปลี่ยนได้หากชีตต้นแบบสูตรอยู่ชีตอื่น
var COL_MONEY = 12, COL_BARCODE = 20, COL_STATUS = 21, COL_SORT = 22;
var CACHE_MANIFEST = "barcode_v4_index";
var CACHE_TTL = 21600;
var SYNC_LIMIT_MS = 270000;
var SYNC_BATCH_SIZE = 400;
var STATUS_OK = "OK", STATUS_MISSING = "ไม่พบข้อมูล", STATUS_DUP = "ข้อมูลซ้ำ";
var COLOR_OK = "#ccffcc", COLOR_MISSING = "#ffff99", COLOR_ERROR = "#ffcccc";

// ================= ติดตั้ง trigger =================
function setupDatabaseSyncTriggers() {
    var ss = SpreadsheetApp.getActiveSpreadsheet();
    if (!ss || !ss.getSheetByName(DB_SHEET) ||
        ss.getSheetByName(DB_SHEET).getMaxColumns() < DB_MAX_COLS) {
        throw new Error("ต้องเรียกจากไฟล์ Google Sheets ที่มี DataBase คอลัมน์ A:N");
    }
    PropertiesService.getScriptProperties().setProperty("barcode_v4_spreadsheet", ss.getId());
    var handlers = ["onDatabaseEdit", "autoCheckMissingBills", "rebuildBillIndex", "onEdit", "barcodeOnEdit"];
    ScriptApp.getProjectTriggers().forEach(function(t) {
        if (handlers.indexOf(t.getHandlerFunction()) !== -1 &&
            (t.getTriggerSource() === ScriptApp.TriggerSource.CLOCK || t.getTriggerSourceId() === ss.getId())) {
            ScriptApp.deleteTrigger(t);
        }
    });
    ScriptApp.newTrigger("barcodeOnEdit").forSpreadsheet(ss).onEdit().create();
    ScriptApp.newTrigger("onDatabaseEdit").forSpreadsheet(ss).onEdit().create();
    ScriptApp.newTrigger("autoCheckMissingBills").timeBased().everyMinutes(5).create();
    ScriptApp.newTrigger("rebuildBillIndex").timeBased().everyMinutes(10).create();
    console.log("[SETUP] OK: authorized barcode edit + DB edit + sync 5 min + index 10 min");
    try { rebuildBillIndex(); } catch (err) {
        console.warn("[SETUP] Trigger พร้อมแล้ว แต่สร้าง Index ไม่สำเร็จ: " + err.message);
    }
}

function getSyncSpreadsheet() {
    var ss = SpreadsheetApp.getActiveSpreadsheet();
    if (ss) return ss;
    var id = PropertiesService.getScriptProperties().getProperty("barcode_v4_spreadsheet");
    if (!id) throw new Error("กรุณา Run setupDatabaseSyncTriggers ก่อน");
    return SpreadsheetApp.openById(id);
}

// ================= BillIndex / Row-only cache =================
// Cache เก็บ [เลขบิล, เลขแถว] เท่านั้น ไม่เก็บข้อมูล A:N ที่อาจเปลี่ยนได้
function rebuildBillIndex() {
    var started = Date.now();
    var ss = getSyncSpreadsheet();
    var db = ss.getSheetByName(DB_SHEET);
    if (!db) throw new Error("ไม่พบ DataBase");
    var indexData = [];
    readDbBillRows(db, DATA_START_ROW, db.getLastRow(), function(bill, row) {
        indexData.push([bill, row]);
    });
    indexData.sort(function(a, b) {
        return a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] - b[1];
    });
    var index = ss.getSheetByName(INDEX_SHEET_NAME) || ss.insertSheet(INDEX_SHEET_NAME);
    var requiredRows = indexData.length + 1;
    var oldLastRow = index.getLastRow();
    // ใช้แค่ A:B; คอลัมน์ว่างที่เหลือกินโควตา 20 ล้านเซลล์ของไฟล์
    if (index.getMaxColumns() > 2) index.deleteColumns(3, index.getMaxColumns() - 2);
    if (index.getMaxRows() < requiredRows) {
        index.insertRowsAfter(index.getMaxRows(), requiredRows - index.getMaxRows());
    }
    index.getRange(1, 1, 1, 2).setValues([["BillNumber", "RowInDB"]]);
    for (var i = 0; i < indexData.length; i += 20000) {
        var chunk = indexData.slice(i, i + 20000);
        index.getRange(i + 2, 1, chunk.length, 2).setValues(chunk);
    }
    if (oldLastRow > requiredRows) {
        index.getRange(requiredRows + 1, 1, oldLastRow - requiredRows, 2).clearContent();
    }
    index.hideSheet();
    cacheBoundaries(indexData);
    console.log("[INDEX] " + indexData.length + " rows; " + (Date.now() - started) + "ms");
}

function readDbBillRows(db, first, last, visit) {
    for (var start = first; start <= last; start += 50000) {
        var values = db.getRange(start, 3, Math.min(50000, last - start + 1), 1).getValues();
        for (var i = 0; i < values.length; i++) {
            var bill = parseBillNumber(values[i][0]);
            if (bill) visit(bill, start + i);
        }
    }
}

function cacheBoundaries(indexData) {
    var cache = CacheService.getScriptCache();
    var version = Utilities.getUuid();
    var boundaries = [], entries = {};
    for (var i = 0; i < indexData.length; i += INDEX_CHUNK_SIZE) {
        var chunk = indexData.slice(i, i + INDEX_CHUNK_SIZE);
        boundaries.push(chunk[0][0]);
        var payload = JSON.stringify(chunk);
        if (payload.length * 3 <= 100000) {
            entries[CACHE_MANIFEST + "_" + version + "_" + (boundaries.length - 1)] = payload;
        }
    }
    // Publish manifest หลัง chunks; cache อาจหายก่อนหมดอายุ จึงมี TextFinder สำรอง
    try {
        if (Object.keys(entries).length) cache.putAll(entries, CACHE_TTL);
        var manifest = JSON.stringify({ version: version, boundaries: boundaries });
        if (manifest.length * 3 <= 100000) cache.put(CACHE_MANIFEST, manifest, CACHE_TTL);
    } catch (err) {
        console.warn("[INDEX CACHE] " + err.message);
    }
}

function binarySearchBoundary(boundaries, target) {
    var low = 0, high = boundaries.length - 1;
    while (low <= high) {
        var mid = Math.floor((low + high) / 2);
        if (boundaries[mid] <= target) low = mid + 1;
        else high = mid - 1;
    }
    return Math.max(0, high);
}

function binarySearchInChunk(chunk, target) {
    var low = 0, high = chunk.length - 1;
    while (low <= high) {
        var mid = Math.floor((low + high) / 2);
        if (chunk[mid][0] === target) return chunk[mid][1];
        if (chunk[mid][0] < target) low = mid + 1;
        else high = mid - 1;
    }
    return -1;
}

function findRecordByIndex(ss, db, billNumber, metrics) {
    var bill = parseBillNumber(billNumber);
    if (!bill) return null;
    try {
        var cache = CacheService.getScriptCache();
        var manifest = JSON.parse(cache.get(CACHE_MANIFEST) || "null");
        if (manifest && manifest.boundaries.length) {
            var chunkIndex = binarySearchBoundary(manifest.boundaries, bill);
            var chunk = JSON.parse(cache.get(CACHE_MANIFEST + "_" + manifest.version + "_" + chunkIndex) || "null");
            var row = chunk ? binarySearchInChunk(chunk, bill) : -1;
            if (row >= DATA_START_ROW) {
                var record = db.getRange(row, 1, 1, DB_MAX_COLS).getValues()[0];
                // ตรวจเลขบิลจริงทุกครั้ง: index เก่าเมื่อย้าย/แทรก/ลบแถวไม่ทำให้ข้อมูลผิดบิล
                if (parseBillNumber(record[2]) === bill) {
                    if (metrics) metrics.lookup = "index-hit";
                    return record;
                }
            }
        }
    } catch (err) {
        console.warn("[INDEX FALLBACK] " + err.message);
    }
    if (metrics) metrics.lookup = "textfinder";
    return findRecordInBigData(db, bill, 3);
}

function escapeRegex(text) {
    return String(text).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function findRecordInBigData(db, bill, colIndex) {
    var count = db.getLastRow() - DATA_START_ROW + 1;
    if (count <= 0) return null;
    var found = db.getRange(DATA_START_ROW, colIndex, count, 1)
        .createTextFinder("^\\s*" + escapeRegex(bill) + "\\s*$")
        .useRegularExpression(true).matchCase(true).matchEntireCell(true).findNext();
    if (!found) return null;
    var record = db.getRange(found.getRow(), 1, 1, DB_MAX_COLS).getValues()[0];
    return parseBillNumber(record[2]) === bill ? record : null;
}

// ================= Barcode และ Sort (installable trigger) =================
function barcodeOnEdit(e) {
    if (!e || !e.range) return;
    var range = e.range, sheet = range.getSheet(), name = sheet.getName();
    if (name === DB_SHEET || name === INDEX_SHEET_NAME) return;
    if (range.getNumRows() !== 1 || range.getNumColumns() !== 1) return;
    var row = range.getRow(), col = range.getColumn();
    var isSort = row === 1 && col === COL_SORT;
    if (!isSort && (row < DATA_START_ROW || col !== COL_BARCODE)) return;

    var started = Date.now(), metrics = { result: "ignored" };
    var lock = LockService.getDocumentLock();
    try {
        lock.waitLock(15000);
        // อ่านเมื่อได้ lock แล้ว เพื่อไม่เขียนทับ scan ใหม่ที่เข้ามาก่อนหน้า
        var val = String(range.getValue()).trim();
        if (e.value !== undefined && String(e.value).trim() !== val) {
            metrics.result = "superseded";
            return;
        }
        if (isSort) {
            sortBills(sheet, range, val, e.source);
            metrics.result = "sort";
        } else {
            metrics.result = processBarcode(e.source, sheet, range, row, val, metrics);
        }
        SpreadsheetApp.flush();
    } catch (err) {
        metrics.result = "error";
        console.error("[EDIT] " + err.message);
        throw err;
    } finally {
        if (lock.hasLock()) lock.releaseLock();
        console.log("[EDIT] " + JSON.stringify(metrics) + " " + (Date.now() - started) + "ms");
    }
}

function processBarcode(ss, sheet, range, row, raw, metrics) {
    var statusCell = sheet.getRange(row, COL_STATUS);
    if (!raw) {
        range.setBackground(null);
        statusCell.clearContent().clearNote().setBackground(null);
        clearOwnedData(sheet, row);
        return "clear";
    }
    var bill = parseBillNumber(raw);
    var code = getStationCode(bill);
    if (code === null) {
        clearOwnedData(sheet, row);
        setError(range, statusCell, "รูปแบบผิด");
        range.activate();
        return "invalid";
    }
    // แสดงเลข CR แทนลิงก์ทันที ก่อนค้น DataBase ซึ่งใช้เวลานานกว่า
    if (bill !== raw) {
        range.setValue(bill);
        SpreadsheetApp.flush();
    }
    var db = ss.getSheetByName(DB_SHEET);
    if (!db) {
        clearOwnedData(sheet, row);
        setNotFound(range, statusCell, STATUS_MISSING);
        return "database-missing";
    }
    var record = findRecordByIndex(ss, db, bill, metrics);
    var target = getTargetSheetName(bill, record);
    if (!target && code !== "000") target = findStationNameInBigData(db, code, 3, 5);
    if (!validTargetSheetName(target)) {
        clearOwnedData(sheet, row);
        setError(range, statusCell, "ไม่พบรหัสสถานี " + code);
        range.activate();
        return "unknown-station";
    }

    // พฤติกรรมเดิม: อยู่ผิดชีตให้พาไปช่องยิงของสถานีที่ถูกต้อง (ไม่บันทึกให้อัตโนมัติ)
    if (sheet.getName() !== target) {
        var targetSheet = ss.getSheetByName(target);
        var newlyCreated = !targetSheet;
        if (!targetSheet) {
            try {
                targetSheet = createStationSheet(ss, sheet, target);
            } catch (err) {
                var detail = "สถานี: " + target + "\n" + (err.message || String(err));
                console.error("[STATION CREATE] " + detail);
                // คงข้อมูลเดิมไว้หากสร้างสถานีไม่สำเร็จ และแสดง error จริงโดยไม่ต้องชี้ Note
                setError(range, statusCell, "สร้างชีทไม่ได้: " + (err.message || String(err)));
                statusCell.setNote(detail);
                range.activate();
                return "station-create-error";
            }
        }
        clearOwnedData(sheet, row);
        range.clearContent().setBackground(null);
        statusCell.clearContent().clearNote().setBackground(null);
        targetSheet.activate();
        var next = newlyCreated ? DATA_START_ROW : Math.max(DATA_START_ROW, getLastRowInColumn(targetSheet, 1) + 1);
        activateBarcode(targetSheet, next);
        return "redirect";
    }

    if (checkDuplicateOptimized(sheet, bill, 2, row)) {
        clearOwnedData(sheet, row);
        sheet.getRange(row, COL_BARCODE, 1, 2).setValues([[bill, STATUS_DUP]]).setBackground(COLOR_ERROR);
        range.activate();
        return "duplicate";
    }
    if (!record) {
        clearOwnedData(sheet, row);
        sheet.getRange(row, COL_BARCODE, 1, 2).setValues([[bill, STATUS_MISSING]]).setBackground(COLOR_MISSING);
        range.activate();
        return "not-found";
    }
    sheet.getRange(row, 1, 1, 9).setValues([mapRecord(record)]);
    sheet.getRange(row, COL_MONEY).setFormula(moneyFormula(row));
    sheet.getRange(row, COL_BARCODE, 1, 2).setValues([[bill, STATUS_OK]]).setBackground(COLOR_OK);
    // ล้าง Note เก่าเมื่อมีการบันทึกสำเร็จ
    statusCell.clearNote();
    // Enter จากเครื่องยิงพาลงแถวถัดไปแล้ว ย้ายซ้ำจะรบกวนบิลที่กำลังยิง ยกเว้นแถวสุดท้ายที่ไม่มีแถวให้ลง
    if (row === sheet.getMaxRows()) activateBarcode(sheet, row + 1);
    return "ok";
}

// สร้างชีตเปล่าก่อน ไม่คัดลอก grid หรือประวัติบิลทั้งชีต
function createStationSheet(ss, source, name) {
    var created = null, stage = "ตรวจสอบชื่อชีต";
    try {
        if (!validTargetSheetName(name) || name.length > 100) {
            throw new Error("ชื่อชีตไม่ถูกต้องหรือยาวเกิน 100 ตัวอักษร");
        }
        // ป้องกันการสร้างซ้ำหากชีตมีอยู่แล้ว
        var existing = ss.getSheetByName(name);
        if (existing) return existing;
        stage = "สร้างชีตเปล่า";
        created = ss.insertSheet(name);
        stage = "เตรียมคอลัมน์และหัวตาราง";
        var cols = Math.min(source.getMaxColumns(), Math.max(COL_SORT, source.getLastColumn()));
        var requiredCols = Math.max(COL_SORT, cols);
        if (created.getMaxColumns() < requiredCols) {
            created.insertColumnsAfter(created.getMaxColumns(), requiredCols - created.getMaxColumns());
        }
        source.getRange(1, 1, HEADER_ROWS, cols)
            .copyTo(created.getRange(1, 1, HEADER_ROWS, cols));
        // ไม่คัดลอกคำสั่ง sort ที่อาจค้างอยู่ใน V1
        var sortCell = created.getRange(1, COL_SORT);
        if ([">", "<"].indexOf(String(sortCell.getValue()).trim()) !== -1) sortCell.clearContent();
        stage = "คัดลอกสูตร L:S";
        var formulaGrid = stationFormulaGrid(ss, source);
        var copied = copyNewStationFormulas(created, formulaGrid);
        if (!copied) console.warn("[STATION FORMULAS] ไม่พบสูตร L:S ในชีตต้นทางหรือต้นแบบ");
        stage = "จัดรูปแบบตาราง";
        // งานตกแต่งไม่ควรทำให้ระบบสร้างชีตล้มเหลว; ไม่มีการคัดลอกค่าบิลจากแถว 3 เป็นต้นไป
        try {
            source.getRange(DATA_START_ROW, 1, 1, cols)
                .copyFormatToRange(created, 1, cols, DATA_START_ROW, created.getMaxRows());
            created.getRange(DATA_START_ROW, COL_BARCODE, created.getMaxRows() - HEADER_ROWS, 2)
                .setBackground(null);
        } catch (formatErr) { console.warn("[STATION FORMAT] " + formatErr.message); }
        try {
            // รักษาความกว้างคอลัมน์และความสูงหัวตาราง โดยรวมคอลัมน์ที่กว้างเท่ากัน
            var start = 1, width = source.getColumnWidth(1);
            for (var col = 2; col <= cols; col++) {
                var nextWidth = source.getColumnWidth(col);
                if (nextWidth !== width) {
                    created.setColumnWidths(start, col - start, width);
                    start = col;
                    width = nextWidth;
                }
            }
            created.setColumnWidths(start, cols - start + 1, width);
            for (var row = 1; row <= HEADER_ROWS; row++) {
                created.setRowHeight(row, source.getRowHeight(row));
            }
            created.setFrozenRows(Math.min(source.getFrozenRows(), HEADER_ROWS));
            created.setFrozenColumns(Math.min(source.getFrozenColumns(), cols));
        } catch (layoutErr) { console.warn("[STATION LAYOUT] " + layoutErr.message); }
        return created;
    } catch (err) {
        var message = stage + ": " + (err.message || String(err));
        if (created) {
            try { ss.deleteSheet(created); }
            catch (cleanupErr) { message += " | ลบชีตใหม่ไม่ได้: " + cleanupErr.message; }
        }
        throw new Error(message);
    }
}

// อ่านเฉพาะสูตร A1 (ไม่ใช่ผลคำนวณ) แถว 3 เป็นต้นไป; พิกัดปลายทางตรงกับต้นทาง
function readStationFormulaGrid(sheet, maxCount) {
    if (!sheet || sheet.getMaxColumns() < COL_MONEY + FORMULA_COLS - 1) return [];
    var count = Math.min(sheet.getLastRow() - HEADER_ROWS, maxCount);
    if (count <= 0) return [];
    var grid = sheet.getRange(DATA_START_ROW, COL_MONEY, count, FORMULA_COLS).getFormulas();
    while (grid.length && !grid[grid.length - 1].some(Boolean)) grid.pop();
    return grid;
}

// ใช้สูตรของชีตที่ยิงก่อน; ถ้าคอลัมน์ใดไม่มีสูตรเลย ให้ใช้สูตรจากชีตต้นแบบ
// ไม่เติมสูตรลงช่องว่างรายเซลล์จากต่างชีต เพราะช่องว่างอาจตั้งใจเว้นหรือเป็นผลของ ARRAYFORMULA
function stationFormulaGrid(ss, source) {
    var own = readStationFormulaGrid(source, STATION_ROWS - HEADER_ROWS);
    var missing = Array.from({ length: FORMULA_COLS }, function(_, col) {
        return !own.some(function(row) { return !!row[col]; });
    });
    var template = ss.getSheetByName(FORMULA_TEMPLATE_SHEET);
    if (!missing.some(Boolean) || !template || template.getSheetId() === source.getSheetId()) return own;
    var fallback = readStationFormulaGrid(template, STATION_ROWS - HEADER_ROWS);
    var grid = [];
    for (var i = 0; i < Math.max(own.length, fallback.length); i++) {
        grid.push(missing.map(function(useFallback, col) {
            var row = (useFallback ? fallback : own)[i];
            return row ? row[col] : "";
        }));
    }
    while (grid.length && !grid[grid.length - 1].some(Boolean)) grid.pop();
    return grid;
}

function ensureFormulaRows(sheet, count) {
    var required = HEADER_ROWS + count;
    var current = sheet.getMaxRows();
    if (required > current) sheet.insertRowsAfter(current, required - current);
}

function copyNewStationFormulas(sheet, grid) {
    if (!grid.length) return 0;
    ensureFormulaRows(sheet, grid.length);
    // ปลายทางใหม่ยังไม่มีข้อมูล: เขียนสูตรทั้งหมดด้วยคำสั่งเดียว ไม่คัดลอกค่าคงที่
    sheet.getRange(DATA_START_ROW, COL_MONEY, grid.length, FORMULA_COLS).setFormulas(grid);
    return grid.reduce(function(n, row) { return n + row.filter(Boolean).length; }, 0);
}

// กู้สูตรเฉพาะชีตที่เปิดอยู่: ไม่เขียนทับสูตรหรือค่าที่มีอยู่แล้ว
function repairActiveStationFormulas() {
    var ss = SpreadsheetApp.getActiveSpreadsheet();
    if (!ss) throw new Error("ต้องเปิด Google Sheets ก่อน");
    var sheet = ss.getActiveSheet(), template = ss.getSheetByName(FORMULA_TEMPLATE_SHEET);
    if (!template) throw new Error("ไม่พบชีตต้นแบบ: " + FORMULA_TEMPLATE_SHEET);
    if (!validTargetSheetName(sheet.getName()) || sheet.getSheetId() === template.getSheetId()) {
        throw new Error("กรุณาเลือกชีตสถานีที่ต้องการกู้สูตร ไม่ใช่ DataBase, BillIndex หรือชีตต้นแบบ");
    }
    var lock = LockService.getDocumentLock();
    lock.waitLock(15000);
    try {
        // เติมเท่าที่ชีตมีแถวอยู่ ไม่ขยายชีตตามต้นแบบ
        var grid = readStationFormulaGrid(template, sheet.getMaxRows() - HEADER_ROWS);
        if (!grid.length) throw new Error("ไม่พบสูตร L:S ตั้งแต่แถว 3 ในชีตต้นแบบ: " + FORMULA_TEMPLATE_SHEET);
        if (sheet.getMaxColumns() < COL_MONEY + FORMULA_COLS - 1) throw new Error("ชีตปลายทางมีคอลัมน์ไม่ถึง S");
        var range = sheet.getRange(DATA_START_ROW, COL_MONEY, grid.length, FORMULA_COLS);
        var old = range.getFormulas(), values = range.getValues(), count = 0;
        // เติมเป็นช่วงต่อเนื่องทีละคอลัมน์ โดยข้ามทั้งสูตรเดิมและค่าที่กรอกเอง
        for (var col = 0; col < FORMULA_COLS; col++) {
            for (var i = 0; i < grid.length;) {
                if (!grid[i][col] || old[i][col] || values[i][col] !== "") { i++; continue; }
                var start = i, formulas = [];
                while (i < grid.length && grid[i][col] && !old[i][col] && values[i][col] === "") {
                    formulas.push([grid[i][col]]); i++;
                }
                sheet.getRange(DATA_START_ROW + start, COL_MONEY + col, formulas.length, 1).setFormulas(formulas);
                count += formulas.length;
            }
        }
        SpreadsheetApp.flush();
        ss.toast("กู้สูตร L:S จำนวน " + count + " เซลล์", "เรียบร้อย", 5);
        console.log("[FORMULA REPAIR] " + sheet.getName() + ": " + count + " cells");
        return count;
    } finally { lock.releaseLock(); }
}

function sortBills(sheet, range, val, ss) {
    if (val !== ">" && val !== "<") return;
    var last = Math.max(getLastRowInColumn(sheet, 2), getLastRowInColumn(sheet, COL_BARCODE));
    if (last < DATA_START_ROW) { range.clearContent(); return; }
    var count = last - HEADER_ROWS;
    var bills = sheet.getRange(DATA_START_ROW, 2, count, 1).getValues();
    var blank = val === ">" ? Number.MIN_SAFE_INTEGER : Number.MAX_SAFE_INTEGER;
    var values = bills.map(function(x) { return [extractRunNumber(x[0]) || blank]; });
    var helper = Math.max(sheet.getLastColumn(), COL_SORT) + 1;
    if (helper > sheet.getMaxColumns()) sheet.insertColumnsAfter(sheet.getMaxColumns(), helper - sheet.getMaxColumns());
    var helperRange = sheet.getRange(DATA_START_ROW, helper, count, 1);
    try {
        helperRange.setValues(values);
        sheet.getRange(DATA_START_ROW, 1, count, helper).sort({ column: helper, ascending: val === ">" });
    } finally {
        helperRange.clearContent();
    }
    range.clearContent();
    ss.toast("จัดเรียงเสร็จสิ้น (" + count + " รายการ)", "เรียบร้อย", 3);
}

function ensureStationRow(sheet, row) {
    var max = sheet.getMaxRows();
    if (row > max) {
        // ชีตเต็ม: เติมแถวพร้อมสูตร L:S จากแถวสุดท้าย (R1C1 เลื่อนเลขแถวให้เอง)
        var formulas = sheet.getRange(max, COL_MONEY, 1, FORMULA_COLS).getFormulasR1C1()[0];
        sheet.insertRowsAfter(max, STATION_ROWS);
        sheet.getRange(max + 1, COL_MONEY, STATION_ROWS, FORMULA_COLS).setFormulasR1C1(Array(STATION_ROWS).fill(formulas));
        sheet.getRange(max + 1, COL_BARCODE, STATION_ROWS, 2).setBackground(null);
    }
}

function activateBarcode(sheet, row) {
    ensureStationRow(sheet, row);
    sheet.getRange(row, COL_BARCODE).activate();
}

function clearOwnedData(sheet, row) {
    sheet.getRange(row, 1, 1, 9).clearContent();
    sheet.getRange(row, COL_MONEY).clearContent();
}

// ================= แถบยิงบิลด้านข้าง =================
function onOpen() {
    SpreadsheetApp.getUi().createMenu("ยิงบิล").addItem("เปิดแถบยิงบิล", "openScanSidebar").addToUi();
}

function openScanSidebar() {
    SpreadsheetApp.getUi().showSidebar(HtmlService.createHtmlOutput(scanSidebarHtml()).setTitle("ยิงบิล"));
}

// บันทึกบิลลงชีตสถานีที่ถูกต้อง; ยิงซ้ำหลังเน็ตหลุดได้ปลอดภัย เพราะเช็คซ้ำก่อนเขียนเสมอ
function scanFromSidebar(raw) {
    var started = Date.now(), metrics = {};
    var bill = parseBillNumber(raw), code = getStationCode(bill);
    if (code === null) return { status: "รูปแบบผิด" };
    var lock = LockService.getDocumentLock();
    lock.waitLock(30000);
    try {
        var ss = SpreadsheetApp.getActiveSpreadsheet();
        var db = ss.getSheetByName(DB_SHEET);
        if (!db) throw new Error("ไม่พบ DataBase");
        var record = findRecordByIndex(ss, db, bill, metrics);
        var target = getTargetSheetName(bill, record);
        if (!target && code !== "000") target = findStationNameInBigData(db, code, 3, 5);
        if (!validTargetSheetName(target)) return { status: "ไม่พบรหัสสถานี " + code };
        var sheet = ss.getSheetByName(target) ||
            createStationSheet(ss, ss.getSheetByName(FORMULA_TEMPLATE_SHEET), target);
        // บิลที่รอข้อมูลจาก DataBase มีเลขแค่ในคอลัมน์ T จึงต้องเช็คทั้ง B และ T
        if (checkDuplicateOptimized(sheet, bill, 2, 0) || checkDuplicateOptimized(sheet, bill, COL_BARCODE, 0)) {
            return { status: STATUS_DUP, sheet: target };
        }
        var row = Math.max(HEADER_ROWS, getLastRowInColumn(sheet, 1), getLastRowInColumn(sheet, COL_BARCODE)) + 1;
        ensureStationRow(sheet, row);
        if (record) {
            sheet.getRange(row, 1, 1, 9).setValues([mapRecord(record)]);
            sheet.getRange(row, COL_MONEY).setFormula(moneyFormula(row));
        }
        var status = record ? STATUS_OK : STATUS_MISSING;
        sheet.getRange(row, COL_BARCODE, 1, 2).setValues([[bill, status]])
            .setBackground(record ? COLOR_OK : COLOR_MISSING);
        SpreadsheetApp.flush();
        return { status: status, sheet: target, row: row };
    } finally {
        lock.releaseLock();
        console.log("[SIDEBAR] " + JSON.stringify(metrics) + " " + (Date.now() - started) + "ms");
    }
}

function scanSidebarHtml() {
    return `<!DOCTYPE html><html lang="th"><head><meta charset="utf-8"><style>
body{font:14px sans-serif;margin:12px;color:#202124}
label{font-weight:bold}
input{box-sizing:border-box;width:100%;margin:6px 0;padding:12px 8px;font-size:16px;border:3px solid #c5221f;background:#fce8e6}
input:focus{outline:none;border-color:#188038;background:#fff}
input:disabled{border-color:#c5221f;background:#dadce0}
#hint{color:#c5221f;font-weight:bold}
input:focus~#hint{visibility:hidden}
#pending{margin:8px 0}
ol{list-style:none;margin:0;padding:0}
li{margin:4px 0;padding:8px;background:#f1f3f4;overflow-wrap:anywhere}
li b{display:block}
#stop{margin:8px 0;padding:12px;background:#c5221f;color:#fff;font-size:18px;font-weight:bold}
#stop[hidden]{display:none}
#stop p{margin:6px 0;font-size:13px;font-weight:normal;overflow-wrap:anywhere}
#stop button{width:100%;padding:10px;font-size:16px}
li.ok{background:#ccffcc}li.warn{background:#ffff99}li.error{background:#ffcccc}
</style></head><body>
<form id="form"><label for="scan">ช่องยิงบาร์โค้ด</label>
<input id="scan" autocomplete="off" spellcheck="false" autofocus>
<div id="hint">คลิกช่องนี้ก่อนยิง</div></form>
<div id="stop" role="alert" hidden><span id="stop-count"></span><p id="stop-reason"></p>
<p>บิลในรายการสีเทายังอยู่ครบ กดลองบันทึกต่อ ถ้าไม่ได้ ให้เปิดแถบใหม่จากเมนู ยิงบิล</p>
<button id="retry" type="button">ลองบันทึกต่อ</button></div>
<div id="pending" role="status">บันทึกครบแล้ว</div>
<ol id="list" aria-live="polite"></ol>
<script>
${parseBillNumber}
var input = document.getElementById("scan"), list = document.getElementById("list");
var queue = [], saving = false, stopped = false, failures = 0;
function show() {
    // shortcut: แถบที่เปิดพร้อมกันหลายแท็บใช้ที่เก็บเดียวกัน, แยกตามแท็บเมื่อมีคนยิงหลายแท็บในเครื่องเดียว
    try { localStorage.setItem("pendingBills", JSON.stringify(queue.map(function(job) { return job.bill; }))); }
    catch (err) { /* เบราว์เซอร์ไม่ให้เก็บ: คิวในหน้านี้ยังทำงานได้ */ }
    document.getElementById("pending").textContent = queue.length
        ? "ยังไม่บันทึก " + queue.length + " บิล" + (stopped ? "" : " อย่าเพิ่งปิดแถบนี้") : "บันทึกครบแล้ว";
    document.getElementById("stop").hidden = !stopped;
    document.getElementById("stop-count").textContent = "หยุดยิง ยังไม่บันทึก " + queue.length + " ใบ";
    input.disabled = stopped;
}
function add(bill) {
    var item = document.createElement("li"), number = document.createElement("b"), note = document.createElement("span");
    number.textContent = bill;
    note.textContent = "รอบันทึก";
    item.append(number, note);
    list.prepend(item);
    queue.push({ bill: bill, item: item, note: note });
}
function saveNext() {
    show();
    if (saving || stopped || !queue.length) return;
    saving = true;
    send();
}
// shortcut: บันทึกทีละใบ, ส่งเป็นชุดเมื่อคิวค้างยาวจนรอไม่ไหว
function send() {
    var job = queue[0];
    google.script.run.withSuccessHandler(function(r) {
        job.item.className = r.status === "${STATUS_OK}" ? "ok" : r.status === "${STATUS_MISSING}" ? "warn" : "error";
        job.note.textContent = r.status + (r.sheet ? " · " + r.sheet : "") + (r.row ? " แถว " + r.row : "");
        queue.shift();
        failures = 0;
        saving = false;
        saveNext();
    }).withFailureHandler(function(err) {
        if (++failures <= 3) {
            job.note.textContent = "บันทึกไม่สำเร็จ กำลังลองใหม่ครั้งที่ " + failures;
            setTimeout(send, 3000);
            return;
        }
        job.note.textContent = "ยังไม่บันทึก";
        document.getElementById("stop-reason").textContent = "สาเหตุ: " + err.message;
        saving = false;
        stopped = true;
        show();
    }).scanFromSidebar(job.bill);
}
document.getElementById("retry").onclick = function() {
    stopped = false;
    failures = 0;
    saveNext();
    input.focus();
};
document.getElementById("form").onsubmit = function(event) {
    event.preventDefault();
    var bill = parseBillNumber(input.value);
    input.value = "";
    if (!bill || stopped) return;
    add(bill);
    saveNext();
};
try { JSON.parse(localStorage.getItem("pendingBills") || "[]").forEach(add); }
catch (err) { /* ไม่มีคิวเก่าให้กู้ */ }
saveNext();
window.onfocus = function() { input.focus(); };
input.focus();
</script></body></html>`;
}

// ================= Manual edit + periodic smart sync =================
function onDatabaseEdit(e) {
    if (!e || !e.range || e.range.getSheet().getName() !== DB_SHEET ||
        e.range.getLastRow() < DATA_START_ROW || e.range.getColumn() > DB_MAX_COLS) return;
    autoCheckMissingBills(e);
}

function autoCheckMissingBills(e) {
    var started = Date.now();
    var partial = !!(e && e.range && e.range.getSheet().getName() === DB_SHEET);
    var stats = { mode: partial ? "partial" : "full", sheets: 0, fetched: 0, changed: 0, deferred: 0 };
    // ไม่ให้ sync สองรอบเขียน snapshot เก่าสลับกัน; scan ใช้ document lock แยก
    var syncLock = LockService.getScriptLock();
    if (!syncLock.tryLock(100)) {
        console.log("[SYNC] another sync running; next periodic run will reconcile");
        return;
    }
    try {
        var ss = partial ? e.source : getSyncSpreadsheet();
        var db = ss.getSheetByName(DB_SHEET);
        if (!db) throw new Error("ไม่พบ DataBase");
        var first = partial ? Math.max(DATA_START_ROW, e.range.getRow()) : DATA_START_ROW;
        var last = partial ? e.range.getLastRow() : db.getLastRow();
        var billToRow = new Map();
        // ใช้ DataBase ปัจจุบัน ไม่ใช้ BillIndex ในการ sync
        readDbBillRows(db, first, last, function(bill, row) {
            if (!billToRow.has(bill)) billToRow.set(bill, row);
        });

        var tasks = [], needed = new Set();
        var sheets = ss.getSheets();
        for (var s = 0; s < sheets.length; s++) {
            var sheet = sheets[s], name = sheet.getName();
            if (name === DB_SHEET || name === INDEX_SHEET_NAME || sheet.getMaxColumns() < COL_STATUS) continue;
            var lastRow = getLastRowInColumn(sheet, COL_BARCODE);
            if (lastRow < DATA_START_ROW) continue;
            var codes = sheet.getRange(DATA_START_ROW, COL_BARCODE, lastRow - HEADER_ROWS, 2).getValues();
            var targets = false;
            codes.forEach(function(pair) {
                if (!isSyncCandidate(pair[0], pair[1])) return;
                var bill = parseBillNumber(pair[0]);
                if (billToRow.has(bill)) { needed.add(billToRow.get(bill)); targets = true; }
                else if (!partial) targets = true;
            });
            if (targets) tasks.push({ sheet: sheet, lastRow: lastRow });
        }

        // Global fetch: รวม DB rows ที่จำเป็นจากทุกชีต แล้วอ่านเป็นช่วงใกล้กัน
        var records = new Map();
        var rows = Array.from(needed).sort(function(a, b) { return a - b; });
        var groups = groupDbRows(rows);
        for (var g = 0; g < groups.length; g++) {
            if (Date.now() - started > SYNC_LIMIT_MS) { stats.deferred++; break; }
            var group = groups[g];
            var data = db.getRange(group[0], 1, group[group.length - 1] - group[0] + 1, DB_MAX_COLS).getValues();
            group.forEach(function(dbRow) {
                var record = data[dbRow - group[0]];
                var bill = parseBillNumber(record[2]);
                if (billToRow.get(bill) === dbRow) records.set(bill, record);
            });
        }
        stats.fetched = records.size;

        // อ่านปลายทางใหม่ก่อนเขียนภายใต้ lock เพื่อรองรับ scan/การ sort ที่เพิ่งเกิดขึ้น
        for (var t = 0; t < tasks.length; t++) {
            var task = tasks[t], current = task.sheet;
            for (var start = DATA_START_ROW; start <= task.lastRow; start += SYNC_BATCH_SIZE) {
                if (Date.now() - started > SYNC_LIMIT_MS) {
                    stats.deferred++;
                    console.warn("[SYNC] time guard; remaining rows deferred");
                    return;
                }
                var lock = LockService.getDocumentLock();
                if (!lock.tryLock(1000)) { stats.deferred++; continue; }
                try {
                    var count = Math.min(SYNC_BATCH_SIZE, task.lastRow - start + 1, current.getMaxRows() - start + 1);
                    if (count <= 0) continue;
                    var changes = syncSheetBatch(current, start, count, billToRow, records, partial);
                    stats.changed += changes;
                    if (changes) SpreadsheetApp.flush();
                } finally {
                    lock.releaseLock();
                }
            }
            stats.sheets++;
        }
    } catch (err) {
        console.error("[SYNC ERROR] " + err.stack);
        throw err;
    } finally {
        syncLock.releaseLock();
        console.log("[SYNC] " + JSON.stringify(stats) + " " + (Date.now() - started) + "ms");
    }
}

function isSyncCandidate(raw, status) {
    var bill = parseBillNumber(raw);
    return getStationCode(bill) !== null &&
        (status === STATUS_OK || status === STATUS_MISSING || status === "" ||
            String(status).indexOf("ไม่พบรหัสสถานี ") === 0);
}

function syncSheetBatch(sheet, start, count, billToRow, records, partial) {
    var barcode = sheet.getRange(start, COL_BARCODE, count, 2).getValues();
    var applicable = barcode.some(function(pair) {
        return isSyncCandidate(pair[0], pair[1]) && (!partial || records.has(parseBillNumber(pair[0])));
    });
    if (!applicable) return 0;
    var oldData = sheet.getRange(start, 1, count, 9).getValues();
    var oldFormulas = sheet.getRange(start, COL_MONEY, count, 1).getFormulas();
    var dataWrites = [], formulaWrites = [], statusWrites = [], changed = 0;
    var newlyRecorded = new Set();
    for (var i = 0; i < count; i++) {
        var bill = parseBillNumber(barcode[i][0]), status = barcode[i][1], row = start + i;
        if (!isSyncCandidate(bill, status)) continue;
        var record = records.get(bill);
        var expectedStatus, data, formula;
        if (record) {
            // ไม่ย้ายบิลเดิมที่ OK เมื่อสถานีใน DB เปลี่ยน แต่บิลค้างต้องอยู่ถูกสถานีก่อนกู้ข้อมูล
            var previouslyRecorded = parseBillNumber(oldData[i][1]) === bill;
            if (!previouslyRecorded && getTargetSheetName(bill, record) !== sheet.getName()) continue;
            if (!previouslyRecorded && (newlyRecorded.has(bill) || checkDuplicateOptimized(sheet, bill, 2, row))) {
                expectedStatus = STATUS_DUP;
                data = ["", "", "", "", "", "", "", "", ""];
                formula = "";
            } else {
                expectedStatus = STATUS_OK;
                if (!previouslyRecorded) newlyRecorded.add(bill);
                data = mapRecord(record);
                formula = moneyFormula(row);
            }
        } else if (!partial && !billToRow.has(bill)) {
            // คงข้อมูลเก่าที่เคยบันทึกไว้เมื่อบิลหายจาก DB; แสดงสถานะเตือนแทน
            expectedStatus = STATUS_MISSING;
            if (String(status).indexOf("ไม่พบรหัสสถานี ") === 0) continue;
        } else {
            // ถ้า DB row ถูกย้ายระหว่าง fetch หรือ fetch ยังไม่เสร็จ ห้ามเขียนข้อมูลผิด
            continue;
        }
        var different = false;
        if (data && hasRecordChanged(oldData[i], data)) {
            dataWrites.push({ row: row, values: data }); different = true;
        }
        if (formula !== undefined && oldFormulas[i][0] !== formula) {
            formulaWrites.push({ row: row, values: [formula] }); different = true;
        }
        if (status !== expectedStatus) {
            statusWrites.push({ row: row, values: [expectedStatus] }); different = true;
        }
        if (different) changed++;
    }
    // เขียนเฉพาะส่วนที่เปลี่ยน ไม่แตะข้อมูลที่กรอกเองใน J/K และไม่เขียน T ซ้ำ
    writeBatches(sheet, dataWrites, 1, false);
    writeBatches(sheet, formulaWrites.filter(function(x) { return x.values[0] !== ""; }), COL_MONEY, true);
    groupSheetRows(formulaWrites.filter(function(x) { return x.values[0] === ""; })).forEach(function(group) {
        sheet.getRange(group[0].row, COL_MONEY, group.length, 1).clearContent();
    });
    writeBatches(sheet, statusWrites, COL_STATUS, false);
    [STATUS_OK, STATUS_MISSING, STATUS_DUP].forEach(function(status) {
        var ranges = groupSheetRows(statusWrites.filter(function(x) { return x.values[0] === status; }))
            .map(function(g) { return "T" + g[0].row + ":U" + g[g.length - 1].row; });
        if (ranges.length) sheet.getRangeList(ranges).setBackground(
            status === STATUS_OK ? COLOR_OK : status === STATUS_DUP ? COLOR_ERROR : COLOR_MISSING);
    });
    return changed;
}

function groupDbRows(rows) {
    var groups = [];
    rows.forEach(function(row) {
        var group = groups[groups.length - 1];
        if (!group || row - group[group.length - 1] > 50 || row - group[0] >= 5000) groups.push([row]);
        else group.push(row);
    });
    return groups;
}

function groupSheetRows(items) {
    var groups = [];
    items.forEach(function(item) {
        var group = groups[groups.length - 1];
        if (!group || item.row !== group[group.length - 1].row + 1) groups.push([item]);
        else group.push(item);
    });
    return groups;
}

function writeBatches(sheet, items, column, formulas) {
    groupSheetRows(items).forEach(function(group) {
        var values = group.map(function(x) { return x.values; });
        var range = sheet.getRange(group[0].row, column, values.length, values[0].length);
        if (formulas) range.setFormulas(values);
        else range.setValues(values);
    });
}

function hasRecordChanged(oldRecord, newRecord) {
    return oldRecord.length !== newRecord.length || newRecord.some(function(value, i) {
        var old = oldRecord[i];
        if (old instanceof Date) old = old.getTime();
        if (value instanceof Date) value = value.getTime();
        return old !== value;
    });
}

// ================= Helpers / Mapping เดิม =================
function parseBillNumber(rawVal) {
    if (rawVal === null || rawVal === undefined) return "";
    var str = String(rawVal).trim();
    if (str.indexOf("n=") !== -1 && (str.indexOf("http") === 0 || str.indexOf("?") !== -1)) {
        var match = str.match(/[?&]n=([^&]+)/);
        if (match && match[1]) {
            try { return decodeURIComponent(match[1]).trim(); }
            catch (e) { return match[1].replace(/%2F/gi, "/").trim(); }
        }
    }
    return str;
}

function getStationCode(bill) {
    var match = /^[^/=]*?(\d{3})\/[^/]+$/.exec(bill);
    return match ? match[1] : null;
}

function getTargetSheetName(bill, record) {
    return getStationCode(bill) === "000" ? FACTORY_SHEET :
        record && record[4] ? String(record[4]).trim() : "";
}

function validTargetSheetName(name) {
    return typeof name === "string" && name !== "" && name !== DB_SHEET && name !== INDEX_SHEET_NAME;
}

function extractRunNumber(billString) {
    if (!billString) return 0;
    var parts = String(billString).split("/");
    return parts.length < 2 ? 0 : parseInt(parts[1].replace(/[^0-9]/g, ""), 10) || 0;
}

function mapRecord(record) {
    return [record[0], record[2], record[5], record[6], record[9],
        record[10], record[11], record[12], record[13]];
}

function moneyFormula(row) {
    // ไม่หักค่าน้ำมัน (H) ที่นี่ เพราะคอลัมน์ M หักให้แล้ว
    return "=E" + row + "*J" + row + "+K" + row;
}

function findStationNameInBigData(db, code, colBill, colStation) {
    var count = db.getLastRow() - HEADER_ROWS;
    if (count <= 0) return null;
    // ไม่เก็บชื่อสถานีถาวร เพราะชื่อใน DataBase เปลี่ยนได้
    var found = db.getRange(DATA_START_ROW, colBill, count, 1)
        .createTextFinder("^[^/]*" + escapeRegex(code) + "\\/.*$")
        .useRegularExpression(true).matchEntireCell(true).findNext();
    if (!found) return null;
    var name = db.getRange(found.getRow(), colStation).getValue();
    return name ? String(name).trim() : null;
}

function checkDuplicateOptimized(sheet, val, colIndex, currentRow) {
    var count = sheet.getLastRow() - HEADER_ROWS;
    if (count <= 0) return false;
    return sheet.getRange(DATA_START_ROW, colIndex, count, 1)
        .createTextFinder(val).matchEntireCell(true).matchCase(true).findAll()
        .some(function(cell) { return cell.getRow() !== currentRow; });
}

function getLastRowInColumn(sheet, column) {
    var last = sheet.getLastRow();
    for (var end = last; end > 0;) {
        var first = Math.max(1, end - (end === last ? 499 : 9999));
        var values = sheet.getRange(first, column, end - first + 1, 1).getValues();
        for (var i = values.length - 1; i >= 0; i--) {
            if (values[i][0] !== "" && values[i][0] != null) return first + i;
        }
        end = first - 1;
    }
    return 0;
}

function setSuccess(range, statusCell, msg) {
    range.setBackground(COLOR_OK);
    statusCell.setValue(msg).setBackground(COLOR_OK);
}
function setError(range, statusCell, msg) {
    range.setBackground(COLOR_ERROR);
    statusCell.setValue(msg).setBackground(COLOR_ERROR);
}
function setNotFound(range, statusCell, msg) {
    range.setBackground(COLOR_MISSING);
    statusCell.setValue(msg).setBackground(COLOR_MISSING);
}
