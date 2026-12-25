//! Read-only SQL over the analytics database.
use serde_json::{json, Value};
use sqlx::sqlite::{SqliteConnectOptions, SqliteRow};
use sqlx::{Column, ConnectOptions, Connection, Row, TypeInfo, ValueRef};
use std::path::Path;
use std::time::{Duration, Instant};

const DEFAULT_ROWS: u64 = 200;
const MAX_ROWS: u64 = 5_000;
const TIMEOUT: Duration = Duration::from_secs(20);
/// Some columns hold whole JSON reports. Past this a cell is cut, and says so.
const MAX_CELL_CHARS: usize = 2_000;

pub async fn query(db: &Path, sql: &str, limit: Option<u64>) -> Result<Value, String> {
    run(db, sql, limit.unwrap_or(DEFAULT_ROWS).clamp(1, MAX_ROWS) as usize, TIMEOUT).await
}

async fn run(db: &Path, sql: &str, limit: usize, timeout: Duration) -> Result<Value, String> {
    if sql.trim().is_empty() {
        return Err("Give a SQL SELECT to run".into());
    }
    let mut conn = SqliteConnectOptions::new()
        .filename(db)
        // Opened read-only, so SQLite itself refuses every write.
        .read_only(true)
        .busy_timeout(Duration::from_secs(5))
        .connect()
        .await
        .map_err(|e| format!("Could not open the analytics database: {e}"))?;
    {
        let mut handle = conn.lock_handle().await.map_err(|e| e.to_string())?;
        // Read-only covers this database, not the ones ATTACH opens, and VACUUM
        // INTO writes a new file through ATTACH. With no attachments allowed,
        // neither can touch any other file.
        // SAFETY: the handle is open and exclusively locked by this guard.
        unsafe {
            libsqlite3_sys::sqlite3_limit(handle.as_raw_handle().as_ptr(), libsqlite3_sys::SQLITE_LIMIT_ATTACHED, 0);
        }
        // SQLite runs on its own thread, so dropping the future would not stop a
        // runaway query. This does.
        let deadline = Instant::now() + timeout;
        handle.set_progress_handler(10_000, move || Instant::now() < deadline);
    }

    let mut columns: Vec<String> = Vec::new();
    let mut rows: Vec<Value> = Vec::new();
    let mut more = false;
    let mut cut = false;
    let outcome = {
        use futures_util::TryStreamExt;
        let mut stream = sqlx::query(sql).fetch(&mut conn);
        loop {
            match stream.try_next().await {
                Ok(Some(row)) => {
                    if columns.is_empty() {
                        columns = row.columns().iter().map(|c| c.name().to_owned()).collect();
                    }
                    if rows.len() == limit {
                        more = true;
                        break Ok(());
                    }
                    rows.push(Value::Array((0..row.len()).map(|i| cell(&row, i, &mut cut)).collect()));
                }
                Ok(None) => break Ok(()),
                Err(e) => break Err(e),
            }
        }
    };
    let _ = conn.close().await;
    outcome.map_err(|e| match &e {
        sqlx::Error::Database(d) if d.message() == "interrupted" => {
            format!("Stopped after {} seconds. Narrow the query.", timeout.as_secs())
        }
        sqlx::Error::Database(d) => d.message().to_owned(),
        _ => e.to_string(),
    })?;

    let mut result = json!({ "columns": columns, "rowCount": rows.len(), "rows": rows });
    if more {
        result["truncated"] = json!(format!("Only the first {limit} rows. Raise limit (up to {MAX_ROWS}) or aggregate."));
    }
    if cut {
        result["cutCells"] = json!(format!("Text over {MAX_CELL_CHARS} characters is cut. Use substr() or json_extract()."));
    }
    Ok(result)
}

fn cell(row: &SqliteRow, i: usize, cut: &mut bool) -> Value {
    let Ok(raw) = row.try_get_raw(i) else { return Value::Null };
    if raw.is_null() {
        return Value::Null;
    }
    let kind = raw.type_info().name().to_owned();
    match kind.as_str() {
        "INTEGER" => row.try_get_unchecked::<i64, _>(i).map(Value::from).unwrap_or(Value::Null),
        "REAL" => row.try_get_unchecked::<f64, _>(i).map(Value::from).unwrap_or(Value::Null),
        "BLOB" => {
            let len = row.try_get_unchecked::<&[u8], _>(i).map(<[u8]>::len).unwrap_or(0);
            Value::from(format!("<{len} bytes>"))
        }
        _ => {
            let text = row.try_get_unchecked::<&str, _>(i).unwrap_or_default();
            match text.char_indices().nth(MAX_CELL_CHARS) {
                Some((end, _)) => {
                    *cut = true;
                    Value::from(format!("{}…", &text[..end]))
                }
                None => Value::from(text),
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn block<T>(f: impl std::future::Future<Output = T>) -> T {
        tauri::async_runtime::block_on(f)
    }

    async fn fixture(dir: &Path) -> std::path::PathBuf {
        let path = dir.join("t.db");
        let mut conn = SqliteConnectOptions::new().filename(&path).create_if_missing(true).connect().await.unwrap();
        for sql in [
            "PRAGMA journal_mode = WAL",
            "CREATE TABLE t (id INTEGER, name TEXT, score REAL)",
            "INSERT INTO t VALUES (1, 'a', 1.5), (2, NULL, 2.0), (3, 'c', NULL)",
        ] {
            sqlx::query(sql).execute(&mut conn).await.unwrap();
        }
        conn.close().await.unwrap();
        // As when the app has been idle and closed its connections: queries then
        // have to open a WAL database that has no WAL file.
        assert!(!dir.join("t.db-wal").exists());
        path
    }

    #[test]
    fn reads_typed_rows_and_says_when_it_stops_early() {
        let dir = tempfile::tempdir().unwrap();
        block(async {
            let db = fixture(dir.path()).await;
            let all = query(&db, "SELECT * FROM t ORDER BY id", None).await.unwrap();
            assert_eq!(all["columns"], json!(["id", "name", "score"]));
            assert_eq!(all["rows"], json!([[1, "a", 1.5], [2, null, 2.0], [3, "c", null]]));
            assert!(all.get("truncated").is_none());
            let some = query(&db, "SELECT id, COUNT(*) OVER () AS n FROM t", Some(2)).await.unwrap();
            assert_eq!(some["rowCount"], 2);
            assert!(some["truncated"].is_string());
            let long = query(&db, "SELECT printf('%.*c', 5000, 'x')", None).await.unwrap();
            assert!(long["cutCells"].is_string());
            assert!(query(&db, "SELECT nope FROM t", None).await.unwrap_err().contains("nope"));
        });
    }

    #[test]
    fn cannot_write_or_reach_another_file() {
        let dir = tempfile::tempdir().unwrap();
        block(async {
            let db = fixture(dir.path()).await;
            let other = dir.path().join("other.db");
            for sql in [
                "DELETE FROM t".to_owned(),
                "SELECT 1; DROP TABLE t".to_owned(),
                "WITH x AS (SELECT 1) INSERT INTO t SELECT 9, 'z', 0 FROM x".to_owned(),
                "PRAGMA query_only = 0; UPDATE t SET id = 9".to_owned(),
                format!("ATTACH '{}' AS o", other.display()),
                format!("VACUUM INTO '{}'", other.display()),
            ] {
                assert!(query(&db, &sql, None).await.is_err(), "allowed: {sql}");
            }
            assert!(!other.exists());
            let left = query(&db, "SELECT COUNT(*), SUM(id) FROM t", None).await.unwrap();
            assert_eq!(left["rows"], json!([[3, 6]]));
        });
    }

    #[test]
    fn a_runaway_query_is_stopped() {
        let dir = tempfile::tempdir().unwrap();
        block(async {
            let db = fixture(dir.path()).await;
            let forever = "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n) SELECT COUNT(*) FROM n";
            let error = run(&db, forever, 10, Duration::from_millis(200)).await.unwrap_err();
            assert!(error.contains("Stopped after"), "{error}");
        });
    }
}
