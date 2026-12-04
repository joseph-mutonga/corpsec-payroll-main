from sqlalchemy import create_engine, event
from sqlalchemy.orm import declarative_base, sessionmaker
from application.backend.app.core.config import settings

# Configure SQLite vs MySQL/PostgreSQL connect args
connect_args = {}
if settings.DATABASE_URL.startswith("sqlite"):
    connect_args["check_same_thread"] = False

engine = create_engine(
    settings.DATABASE_URL,
    connect_args=connect_args,
    pool_pre_ping=True
)

if not settings.DATABASE_URL.startswith("sqlite"):
    @event.listens_for(engine, "connect")
    def _set_mysql_kenya_timezone(dbapi_connection, connection_record):
        cursor = dbapi_connection.cursor()
        try:
            cursor.execute("SET time_zone = '+03:00'")
        finally:
            cursor.close()

SessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=engine)

Base = declarative_base()


def get_db():
    db = SessionLocal()
    try:
        yield db
    finally:
        db.close()


def sync_db_schema():
    """Ensure all required columns exist in SQLite and MySQL databases."""
    import os

    if settings.DATABASE_URL.startswith("sqlite"):
        import sqlite3
        db_path = settings.DATABASE_URL.replace("sqlite:///", "")
        if os.path.exists(db_path) and not db_path.startswith(":memory:"):
            try:
                conn = sqlite3.connect(db_path)
                cursor = conn.cursor()

                # 1. Guards table columns check
                cursor.execute("PRAGMA table_info(guards);")
                guard_cols = [c[1] for c in cursor.fetchall()]
                if guard_cols and "primary_site_id" not in guard_cols:
                    cursor.execute("ALTER TABLE guards ADD COLUMN primary_site_id INTEGER;")
                    if "site_id" in guard_cols:
                        cursor.execute("UPDATE guards SET primary_site_id = site_id WHERE primary_site_id IS NULL;")

                # 2. Shifts table columns check
                cursor.execute("PRAGMA table_info(shifts);")
                shift_cols = [c[1] for c in cursor.fetchall()]
                if shift_cols and "is_night_shift" not in shift_cols:
                    cursor.execute("ALTER TABLE shifts ADD COLUMN is_night_shift BOOLEAN DEFAULT 0;")

                # 3. Attendance table columns check
                cursor.execute("PRAGMA table_info(attendance);")
                att_cols = [c[1] for c in cursor.fetchall()]
                if att_cols and "notes" not in att_cols:
                    cursor.execute("ALTER TABLE attendance ADD COLUMN notes TEXT;")

                # 4. Sites table columns check
                cursor.execute("PRAGMA table_info(sites);")
                site_cols = [c[1] for c in cursor.fetchall()]
                if site_cols:
                    if "status" not in site_cols:
                        cursor.execute("ALTER TABLE sites ADD COLUMN status VARCHAR DEFAULT 'ACTIVE';")
                    if "region_id" not in site_cols:
                        cursor.execute("ALTER TABLE sites ADD COLUMN region_id INTEGER;")
                    if "basic_salary" not in site_cols:
                        cursor.execute("ALTER TABLE sites ADD COLUMN basic_salary FLOAT DEFAULT 15000.0;")
                    if "supervisor_id" not in site_cols:
                        cursor.execute("ALTER TABLE sites ADD COLUMN supervisor_id INTEGER;")

                # Guards additional columns check
                if guard_cols:
                    if "basic_salary" not in guard_cols:
                        cursor.execute("ALTER TABLE guards ADD COLUMN basic_salary FLOAT;")
                    if "is_reliever" not in guard_cols:
                        cursor.execute("ALTER TABLE guards ADD COLUMN is_reliever BOOLEAN DEFAULT 0;")

                    # If existing SQLite database has NOT NULL on basic_salary, migrate table schema
                    cursor.execute("PRAGMA table_info(guards);")
                    info = cursor.fetchall()
                    basic_sal_col = next((c for c in info if c[1] == "basic_salary"), None)
                    if basic_sal_col and basic_sal_col[3] == 1:
                        cursor.execute("PRAGMA foreign_keys=OFF;")
                        cursor.execute("SELECT sql FROM sqlite_master WHERE type='table' AND name='guards';")
                        sql_row = cursor.fetchone()
                        if sql_row and "basic_salary FLOAT NOT NULL" in sql_row[0]:
                            new_sql = sql_row[0].replace("basic_salary FLOAT NOT NULL", "basic_salary FLOAT")
                            cursor.execute("CREATE TABLE guards_migration_backup AS SELECT * FROM guards;")
                            cursor.execute("DROP TABLE guards;")
                            cursor.execute(new_sql)
                            cursor.execute("INSERT INTO guards SELECT * FROM guards_migration_backup;")
                            cursor.execute("DROP TABLE guards_migration_backup;")
                        cursor.execute("PRAGMA foreign_keys=ON;")

                # 5. Payroll Errors table columns check
                cursor.execute("PRAGMA table_info(payroll_errors);")
                err_cols = [c[1] for c in cursor.fetchall()]
                if err_cols:
                    if "error_code" not in err_cols:
                        cursor.execute("ALTER TABLE payroll_errors ADD COLUMN error_code VARCHAR;")
                    if "error_message" not in err_cols:
                        cursor.execute("ALTER TABLE payroll_errors ADD COLUMN error_message TEXT;")
                    if "resolution_notes" not in err_cols:
                        cursor.execute("ALTER TABLE payroll_errors ADD COLUMN resolution_notes TEXT;")

                # 6. Payroll Records table columns check
                cursor.execute("PRAGMA table_info(payroll_records);")
                rec_cols = [c[1] for c in cursor.fetchall()]
                if rec_cols:
                    if "employer_nssf_deduction" not in rec_cols:
                        cursor.execute("ALTER TABLE payroll_records ADD COLUMN employer_nssf_deduction FLOAT DEFAULT 0.0;")
                    if "employer_housing_levy_deduction" not in rec_cols:
                        cursor.execute("ALTER TABLE payroll_records ADD COLUMN employer_housing_levy_deduction FLOAT DEFAULT 0.0;")
                    if "paye_breakdown_json" not in rec_cols:
                        cursor.execute("ALTER TABLE payroll_records ADD COLUMN paye_breakdown_json TEXT;")
                    if "off_day_deduction" not in rec_cols:
                        cursor.execute("ALTER TABLE payroll_records ADD COLUMN off_day_deduction FLOAT DEFAULT 0.0;")
                    if "reliever_earnings" not in rec_cols:
                        cursor.execute("ALTER TABLE payroll_records ADD COLUMN reliever_earnings FLOAT DEFAULT 0.0;")
                    if "damage_deduction" not in rec_cols:
                        cursor.execute("ALTER TABLE payroll_records ADD COLUMN damage_deduction FLOAT DEFAULT 0.0;")
                    if "is_on_hold" not in rec_cols:
                        cursor.execute("ALTER TABLE payroll_records ADD COLUMN is_on_hold BOOLEAN DEFAULT 0;")
                    if "hold_reason" not in rec_cols:
                        cursor.execute("ALTER TABLE payroll_records ADD COLUMN hold_reason TEXT;")
                    if "held_by" not in rec_cols:
                        cursor.execute("ALTER TABLE payroll_records ADD COLUMN held_by VARCHAR(255);")
                    if "held_at" not in rec_cols:
                        cursor.execute("ALTER TABLE payroll_records ADD COLUMN held_at DATETIME;")
                    if "released_by" not in rec_cols:
                        cursor.execute("ALTER TABLE payroll_records ADD COLUMN released_by VARCHAR(255);")
                    if "released_at" not in rec_cols:
                        cursor.execute("ALTER TABLE payroll_records ADD COLUMN released_at DATETIME;")
                    if "release_notes" not in rec_cols:
                        cursor.execute("ALTER TABLE payroll_records ADD COLUMN release_notes TEXT;")

                # 7. Supervisor feature: supervisor_id on guards
                cursor.execute("PRAGMA table_info(guards);")
                guard_cols_v2 = [c[1] for c in cursor.fetchall()]
                if guard_cols_v2 and "supervisor_id" not in guard_cols_v2:
                    cursor.execute("ALTER TABLE guards ADD COLUMN supervisor_id INTEGER;")

                # 8. Asset allocations columns check
                cursor.execute("PRAGMA table_info(asset_allocations);")
                alloc_cols = [c[1] for c in cursor.fetchall()]
                if alloc_cols and "staff_id" not in alloc_cols:
                    cursor.execute("ALTER TABLE asset_allocations ADD COLUMN staff_id INTEGER;")

                # 9. Assets columns check
                cursor.execute("PRAGMA table_info(assets);")
                asset_cols = [c[1] for c in cursor.fetchall()]
                if asset_cols and "assigned_to_staff_id" not in asset_cols:
                    cursor.execute("ALTER TABLE assets ADD COLUMN assigned_to_staff_id INTEGER;")

                # 10. Inventory transactions columns check
                cursor.execute("PRAGMA table_info(inventory_transactions);")
                inv_cols = [c[1] for c in cursor.fetchall()]
                if inv_cols and "issued_to_staff_id" not in inv_cols:
                    cursor.execute("ALTER TABLE inventory_transactions ADD COLUMN issued_to_staff_id INTEGER;")

                # 11. Super Guard & Geofencing columns
                cursor.execute("PRAGMA table_info(guards);")
                guard_cols_v3 = [c[1] for c in cursor.fetchall()]
                if guard_cols_v3 and "is_super_guard" not in guard_cols_v3:
                    cursor.execute("ALTER TABLE guards ADD COLUMN is_super_guard BOOLEAN DEFAULT 0;")

                cursor.execute("PRAGMA table_info(sites);")
                site_cols_v2 = [c[1] for c in cursor.fetchall()]
                if site_cols_v2:
                    if "latitude" not in site_cols_v2:
                        cursor.execute("ALTER TABLE sites ADD COLUMN latitude FLOAT;")
                    if "longitude" not in site_cols_v2:
                        cursor.execute("ALTER TABLE sites ADD COLUMN longitude FLOAT;")
                    if "geofence_radius" not in site_cols_v2:
                        cursor.execute("ALTER TABLE sites ADD COLUMN geofence_radius FLOAT DEFAULT 200.0;")
                    if "super_guard_id" not in site_cols_v2:
                        cursor.execute("ALTER TABLE sites ADD COLUMN super_guard_id INTEGER;")

                # 12. Anonymous reporting & Team chat table verification
                cursor.execute("""
                    CREATE TABLE IF NOT EXISTS anonymous_messages (
                        id INTEGER PRIMARY KEY AUTOINCREMENT,
                        message TEXT NOT NULL,
                        created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL
                    );
                """)
                cursor.execute("""
                    CREATE TABLE IF NOT EXISTS team_messages (
                        id INTEGER PRIMARY KEY AUTOINCREMENT,
                        user_id INTEGER NOT NULL,
                        receiver_id INTEGER,
                        channel VARCHAR(255) DEFAULT 'all',
                        sender_name VARCHAR(255) NOT NULL,
                        sender_role VARCHAR(255) NOT NULL,
                        message TEXT,
                        attachment_url VARCHAR(500),
                        attachment_name VARCHAR(255),
                        attachment_type VARCHAR(100),
                        attachment_size INTEGER,
                        is_read BOOLEAN DEFAULT 0,
                        created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL
                    );
                """)
                cursor.execute("PRAGMA table_info(team_messages);")
                tm_cols = [c[1] for c in cursor.fetchall()]
                if tm_cols:
                    if "receiver_id" not in tm_cols:
                        cursor.execute("ALTER TABLE team_messages ADD COLUMN receiver_id INTEGER;")
                    if "channel" not in tm_cols:
                        cursor.execute("ALTER TABLE team_messages ADD COLUMN channel VARCHAR(255) DEFAULT 'all';")
                    if "attachment_url" not in tm_cols:
                        cursor.execute("ALTER TABLE team_messages ADD COLUMN attachment_url VARCHAR(500);")
                    if "attachment_name" not in tm_cols:
                        cursor.execute("ALTER TABLE team_messages ADD COLUMN attachment_name VARCHAR(255);")
                    if "attachment_type" not in tm_cols:
                        cursor.execute("ALTER TABLE team_messages ADD COLUMN attachment_type VARCHAR(100);")
                    if "attachment_size" not in tm_cols:
                        cursor.execute("ALTER TABLE team_messages ADD COLUMN attachment_size INTEGER;")
                    if "is_read" not in tm_cols:
                        cursor.execute("ALTER TABLE team_messages ADD COLUMN is_read BOOLEAN DEFAULT 0;")
                    if "is_pinned" not in tm_cols:
                        cursor.execute("ALTER TABLE team_messages ADD COLUMN is_pinned BOOLEAN DEFAULT 0;")

                cursor.execute("""
                    CREATE TABLE IF NOT EXISTS team_chat_reads (
                        id INTEGER PRIMARY KEY AUTOINCREMENT,
                        user_id INTEGER NOT NULL,
                        channel VARCHAR(255) DEFAULT 'group_operations' NOT NULL,
                        last_read_message_id INTEGER DEFAULT 0 NOT NULL,
                        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL
                    );
                """)

                # Call logs audio recording persistence in SQLite
                cursor.execute("PRAGMA table_info(call_logs);")
                cl_cols_sqlite = [c[1] for c in cursor.fetchall()]
                if cl_cols_sqlite:
                    if "recording_data" not in cl_cols_sqlite:
                        cursor.execute("ALTER TABLE call_logs ADD COLUMN recording_data BLOB;")
                    if "recording_content_type" not in cl_cols_sqlite:
                        cursor.execute("ALTER TABLE call_logs ADD COLUMN recording_content_type VARCHAR(50) DEFAULT 'audio/mpeg';")

                # Guard persistent personal access links encrypted token storage
                cursor.execute("PRAGMA table_info(guard_access_links);")
                gal_cols_sqlite = [c[1] for c in cursor.fetchall()]
                if gal_cols_sqlite and "token_encrypted" not in gal_cols_sqlite:
                    cursor.execute("ALTER TABLE guard_access_links ADD COLUMN token_encrypted TEXT;")

                cursor.execute("PRAGMA table_info(users);")
                user_cols_sqlite = [c[1] for c in cursor.fetchall()]
                if user_cols_sqlite:
                    if "terms_accepted_at" not in user_cols_sqlite:
                        cursor.execute("ALTER TABLE users ADD COLUMN terms_accepted_at DATETIME;")
                    if "terms_version" not in user_cols_sqlite:
                        cursor.execute("ALTER TABLE users ADD COLUMN terms_version VARCHAR(64);")

                conn.commit()
                conn.close()
            except Exception as e:
                print(f"SQLite schema sync notice: {e}")

    # Generic engine-level column synchronization (Supports MySQL & PostgreSQL)
    try:
        from sqlalchemy import inspect as sa_inspect, text
        insp = sa_inspect(engine)
        existing_tables = insp.get_table_names()
        if "users" in existing_tables:
            existing_user_cols = [c["name"] for c in insp.get_columns("users")]
            with engine.connect() as db_conn:
                if "must_change_password" not in existing_user_cols:
                    try:
                        db_conn.execute(text("ALTER TABLE users ADD COLUMN must_change_password BOOLEAN DEFAULT FALSE;"))
                        db_conn.commit()
                    except Exception as ue:
                        print(f"Notice adding column must_change_password to users: {ue}")
                if "activated_at" not in existing_user_cols:
                    try:
                        db_conn.execute(text("ALTER TABLE users ADD COLUMN activated_at DATETIME NULL;"))
                        db_conn.commit()
                    except Exception as ae:
                        print(f"Notice adding column activated_at to users: {ae}")
                if "terms_accepted_at" not in existing_user_cols:
                    try:
                        db_conn.execute(text("ALTER TABLE users ADD COLUMN terms_accepted_at DATETIME NULL;"))
                        db_conn.commit()
                    except Exception as te:
                        print(f"Notice adding column terms_accepted_at to users: {te}")
                if "terms_version" not in existing_user_cols:
                    try:
                        db_conn.execute(text("ALTER TABLE users ADD COLUMN terms_version VARCHAR(64) NULL;"))
                        db_conn.commit()
                    except Exception as tve:
                        print(f"Notice adding column terms_version to users: {tve}")

        if "payroll_records" in existing_tables:
            existing_cols = [c["name"] for c in insp.get_columns("payroll_records")]
            cols_to_add = [
                ("damage_deduction", "FLOAT DEFAULT 0.0"),
                ("is_on_hold", "BOOLEAN DEFAULT 0"),
                ("hold_reason", "TEXT"),
                ("held_by", "VARCHAR(255)"),
                ("held_at", "DATETIME"),
                ("released_by", "VARCHAR(255)"),
                ("released_at", "DATETIME"),
                ("release_notes", "TEXT")
            ]
            with engine.connect() as db_conn:
                for col_name, col_def in cols_to_add:
                    if col_name not in existing_cols:
                        try:
                            db_conn.execute(text(f"ALTER TABLE payroll_records ADD COLUMN {col_name} {col_def};"))
                            db_conn.commit()
                        except Exception as ce:
                            print(f"Notice adding column {col_name} to payroll_records: {ce}")

        if "team_messages" in existing_tables:
            existing_tm_cols = [c["name"] for c in insp.get_columns("team_messages")]
            tm_cols_to_add = [
                ("receiver_id", "INTEGER NULL"),
                ("channel", "VARCHAR(255) DEFAULT 'all'"),
                ("attachment_url", "VARCHAR(500) NULL"),
                ("attachment_name", "VARCHAR(255) NULL"),
                ("attachment_type", "VARCHAR(100) NULL"),
                ("attachment_size", "INT NULL"),
                ("is_read", "BOOLEAN DEFAULT FALSE"),
                ("is_pinned", "BOOLEAN DEFAULT FALSE")
            ]
            with engine.connect() as db_conn:
                for col_name, col_def in tm_cols_to_add:
                    if col_name not in existing_tm_cols:
                        try:
                            db_conn.execute(text(f"ALTER TABLE team_messages ADD COLUMN {col_name} {col_def};"))
                            db_conn.commit()
                        except Exception as ce:
                            print(f"Notice adding column {col_name} to team_messages: {ce}")

        if "call_logs" in existing_tables:
            existing_cl_cols = [c["name"] for c in insp.get_columns("call_logs")]
            is_mysql = "mysql" in engine.dialect.name.lower()
            blob_type = "LONGBLOB" if is_mysql else "BLOB"
            cl_cols = [
                ("recording_url", "TEXT NULL"),
                ("voicemail_url", "TEXT NULL"),
                ("recording_data", f"{blob_type} NULL"),
                ("recording_content_type", "VARCHAR(50) DEFAULT 'audio/mpeg' NULL")
            ]
            with engine.connect() as db_conn:
                for col_name, col_def in cl_cols:
                    if col_name not in existing_cl_cols:
                        try:
                            db_conn.execute(text(f"ALTER TABLE call_logs ADD COLUMN {col_name} {col_def};"))
                            db_conn.commit()
                        except Exception as ce:
                            print(f"Notice adding column {col_name} to call_logs: {ce}")
                    else:
                        if is_mysql and col_name not in ["recording_data"]:
                            try:
                                db_conn.execute(text(f"ALTER TABLE call_logs MODIFY COLUMN {col_name} {col_def};"))
                                db_conn.commit()
                            except Exception:
                                pass

        # Sync Company History & Profile document and amendment columns
        company_tables = [
            "company_profile",
            "company_founding_history",
            "company_milestones",
            "company_ownership_records",
            "company_recommendations",
            "company_services"
        ]
        with engine.connect() as db_conn:
            for tbl in company_tables:
                if tbl in existing_tables:
                    existing_cols = [c["name"] for c in insp.get_columns(tbl)]
                    cols_to_sync = [
                        ("document_url", "VARCHAR(500) NULL"),
                        ("document_name", "VARCHAR(255) NULL")
                    ]
                    if tbl in ["company_milestones", "company_ownership_records", "company_recommendations", "company_services"]:
                        cols_to_sync.append(("updated_at", "DATETIME NULL"))

                    for cname, ctype in cols_to_sync:
                        if cname not in existing_cols:
                            try:
                                db_conn.execute(text(f"ALTER TABLE {tbl} ADD COLUMN {cname} {ctype};"))
                                db_conn.commit()
                            except Exception as c_err:
                                print(f"Notice adding {cname} to {tbl}: {c_err}")

            # Sync GuardLocationLog 500m geofence audit columns
            if "guard_location_logs" in existing_tables:
                loc_cols = [c["name"] for c in insp.get_columns("guard_location_logs")]
                loc_sync = [
                    ("client_uuid", "VARCHAR(64) NULL"),
                    ("speed", "FLOAT NULL"),
                    ("heading", "FLOAT NULL"),
                    ("battery_level", "FLOAT NULL"),
                    ("event_type", "VARCHAR(48) NULL"),
                    ("quality_flag", "VARCHAR(32) DEFAULT 'VALID'"),
                    ("implied_speed_kmh", "FLOAT NULL"),
                    ("site_id", "INTEGER NULL"),
                    ("distance_meters", "FLOAT NULL"),
                    ("geofence_status", "VARCHAR(32) DEFAULT 'WITHIN_SITE'"),
                    ("audit_status", "VARCHAR(32) DEFAULT 'AUTO_OK'"),
                    ("audit_notes", "VARCHAR(500) NULL"),
                    ("reviewed_by_user_id", "INTEGER NULL"),
                    ("reviewed_at", "DATETIME NULL"),
                ]
                for cname, ctype in loc_sync:
                    if cname not in loc_cols:
                        try:
                            db_conn.execute(text(f"ALTER TABLE guard_location_logs ADD COLUMN {cname} {ctype};"))
                            db_conn.commit()
                        except Exception as l_err:
                            print(f"Notice adding {cname} to guard_location_logs: {l_err}")

            # Sync site_invoices for company-wide consolidated billing
            if "site_invoices" in existing_tables:
                inv_col_info = {c["name"]: c for c in insp.get_columns("site_invoices")}
                inv_sync = [
                    ("client_id", "INTEGER NULL"),
                    ("billing_scope", "VARCHAR(32) DEFAULT 'SITE' NOT NULL"),
                ]
                for cname, ctype in inv_sync:
                    if cname not in inv_col_info:
                        try:
                            db_conn.execute(text(f"ALTER TABLE site_invoices ADD COLUMN {cname} {ctype};"))
                            db_conn.commit()
                        except Exception as i_err:
                            print(f"Notice adding {cname} to site_invoices: {i_err}")
                is_mysql = "mysql" in engine.dialect.name.lower()
                if is_mysql and "site_id" in inv_col_info and not inv_col_info["site_id"].get("nullable", True):
                    try:
                        db_conn.execute(text("ALTER TABLE site_invoices MODIFY COLUMN site_id INT NULL;"))
                        db_conn.commit()
                    except Exception as m_err:
                        print(f"Notice making site_invoices.site_id nullable: {m_err}")

            if "guard_access_links" in existing_tables:
                gal_cols = [c["name"] for c in insp.get_columns("guard_access_links")]
                if "token_encrypted" not in gal_cols:
                    try:
                        db_conn.execute(text("ALTER TABLE guard_access_links ADD COLUMN token_encrypted TEXT NULL;"))
                        db_conn.commit()
                    except Exception as g_err:
                        print(f"Notice adding token_encrypted to guard_access_links: {g_err}")

        Base.metadata.create_all(bind=engine)
    except Exception as ge:
        print(f"Engine-level schema sync notice: {ge}")

