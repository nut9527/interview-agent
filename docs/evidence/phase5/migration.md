# V53 → V56 升级实测

2026-12-25 在专用 MySQL 8.4 空库运行。启动参数使用 `--pull=never`、数据目录 tmpfs、仅回环端口 13328，专用用户只访问 `zhizhida_test_p5`。迁移来自刚打包的应用和它的 Flyway 依赖。没有导出、恢复或触碰开发库。

| 步骤 | 断言和读数 |
| --- | --- |
| 连接后检查 | 初始表数 0。连接地址和空库条件不符会中止 |
| Flyway 指定 target 53 | 实际执行 53 条，库中 46 张表（含历史表），50 个外键 |
| 旧版数据 | 向已有 `app_users` 写入一条无登录用途的合成记录，写入后自动提交 |
| 不指定 target 再迁移 | 执行 3 条。增加 7 表、7 外键，历史成功数 56，失败数 0。`validate()` 成功 |
| 再执行一次 | 迁移数 0。按用户名及显示名查到原记录 1 条 |

这个用例覆盖由现有源码构建的标准 V53 库和一条旧数据。生产数据量、非标准历史、升级中途断电、真实备份恢复及锁表时间均未验证。迁移明细与 V49 以前的风险见[静态核对](config.md)。

## 复跑

使用临时副本先执行后端构建。在该副本的独占临时目录把下列源码保存为 `Upgrade.java`。从 Spring Boot JAR 把 `BOOT-INF/lib/` 的 JAR 原样解出到该目录下的 `lib/`。类路径由 `backend/target/classes` 与这些 JAR 组成，排除 `test-classes`。本次将类路径和源文件的绝对路径写入临时 Java 参数文件，运行 `java @upgrade.args`。也可以在 Windows 的副本根目录使用 `java -cp "backend/target/classes;临时目录/lib/*" 临时目录/Upgrade.java`。

数据库由操作者单独新建，限制回环地址与独立用户。仅向本次进程传入 `IT_DATABASE_URL`（`jdbc:mysql://127.0.0.1:13328/zhizhida_test_p5?useSSL=false&allowPublicKeyRetrieval=true&serverTimezone=UTC`）、`IT_DATABASE_USERNAME`、`IT_DATABASE_PASSWORD`。不要向已有服务执行此探针。

```java
import java.sql.*;
import org.flywaydb.core.Flyway;
class Upgrade {
    static final String url = System.getenv("IT_DATABASE_URL");
    static final String user = System.getenv("IT_DATABASE_USERNAME");
    static final String password = System.getenv("IT_DATABASE_PASSWORD");
    static long count(Statement s, String q) throws Exception {
        try (ResultSet r = s.executeQuery("select count(*) from " + q)) {
            r.next();
            return r.getLong(1);
        }
    }
    static void expect(String name, long got, long expected) {
        System.out.println(name + "=" + got);
        if (got != expected) throw new IllegalStateException(name);
    }
    public static void main(String[] args) throws Exception {
        if (!url.startsWith("jdbc:mysql://127.0.0.1:13328/zhizhida_test_p5?"))
            throw new IllegalStateException("isolated database only");
        try (Connection c = DriverManager.getConnection(url, user, password); Statement s = c.createStatement()) {
            String tables = "information_schema.tables where table_schema=database()";
            String refs = "information_schema.referential_constraints where constraint_schema=database()";
            expect("initialTables", count(s,tables), 0);
            var settings = Flyway.configure().dataSource(url,user,password).locations("classpath:db/migration");
            expect("first", settings.target("53").load().migrate().migrationsExecuted, 53);
            long before = count(s,tables), fk = count(s,refs);
            System.out.printf("v53Tables=%d v53Fk=%d%n",before,fk);
            s.executeUpdate("insert into app_users(username,password_hash,display_name) values ('migration_probe',uuid(),'p5')");
            var f = Flyway.configure().dataSource(url,user,password).locations("classpath:db/migration").load();
            expect("delta", f.migrate().migrationsExecuted,3);
            f.validate();
            expect("addedTables",count(s,tables)-before,7);
            expect("addedForeignKeys",count(s,refs)-fk,7);
            expect("succeeded",count(s,"flyway_schema_history where success=1 and version is not null"),56);
            expect("failed",count(s,"flyway_schema_history where success=0"),0);
            expect("rerun", f.migrate().migrationsExecuted,0);
            expect("retained",count(s,"app_users where username='migration_probe' and display_name='p5'"),1);
        }
    }
}
```
