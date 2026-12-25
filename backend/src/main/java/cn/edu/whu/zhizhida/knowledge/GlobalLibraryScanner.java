package cn.edu.whu.zhizhida.knowledge;

import cn.edu.whu.zhizhida.knowledge.domain.KnowledgeText;
import java.io.IOException;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.FileVisitResult;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.nio.file.SimpleFileVisitor;
import java.nio.file.attribute.BasicFileAttributes;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.HashSet;
import java.util.HexFormat;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Objects;
import java.util.Set;
import java.util.concurrent.CancellationException;
import java.util.regex.Pattern;
import org.slf4j.LoggerFactory;

/** 只读扫描内置目录和管理员指定的共享目录。来源标识与规范化正文指纹分别用于增量和去重。 */
final class GlobalLibraryScanner {
    private static final String FORMAT = "global-source-v1";
    private static final Pattern FRONT =
            Pattern.compile(
                    "(?s)\\A---[ \\t]*\\n(.{1,8192}?)\\n(?:---|\\.\\.\\.)[ \\t]*(?:\\n|\\z)");
    private static final Pattern YAML_KEY = Pattern.compile("(?m)^[\\w.-]+[ \\t]*:");
    private static final Pattern TITLE = Pattern.compile("(?m)^#[ \\t]+(.+)$");
    private final ReferenceLibrary library;
    private final KnowledgeDocumentImporter importer;

    GlobalLibraryScanner(ReferenceLibrary library, KnowledgeDocumentImporter importer) {
        this.library = library;
        this.importer = importer;
    }

    record Source(
            String key,
            String rawHash,
            String contentHash,
            String title,
            String topic,
            String origin,
            String url,
            String summary,
            List<String> terms,
            String content) {}

    record Scan(
            List<Source> changed,
            Set<String> seen,
            int unchanged,
            int ignored,
            int failed,
            boolean complete) {}

    Scan scan(Path root, Map<String, String> known) throws IOException {
        List<Source> changes = new ArrayList<>();
        Set<String> seen = new HashSet<>();
        int unchanged = 0;
        for (var entry : library.entries()) {
            checkInterrupted();
            String key = "seed:" + entry.id();
            seen.add(key);
            String text = library.content(entry);
            String raw =
                    sha256(
                            String.join(
                                    "\0",
                                    FORMAT,
                                    key,
                                    entry.title(),
                                    entry.topic(),
                                    entry.sourceName(),
                                    entry.sourceLabel(),
                                    entry.resource(),
                                    entry.url(),
                                    entry.referenceTitle(),
                                    entry.summary(),
                                    String.join("\n", entry.terms()),
                                    text));
            if (raw.equals(known.get(key))) {
                unchanged++;
                continue;
            }
            var body =
                    normalize(text, entry.resource() != null && entry.resource().endsWith(".md"));
            changes.add(
                    new Source(
                            key,
                            raw,
                            sha256(body.content()),
                            entry.referenceTitle() == null ? entry.title() : entry.referenceTitle(),
                            entry.topic(),
                            entry.sourceName(),
                            entry.url(),
                            entry.summary(),
                            entry.terms(),
                            body.content()));
        }

        var files = new Directory();
        if (root != null) {
            root = root.toAbsolutePath().normalize();
            try {
                if (Files.isDirectory(root, LinkOption.NOFOLLOW_LINKS)
                        && root.toRealPath().equals(root)) {
                    files.complete = true;
                    Files.walkFileTree(root, files);
                }
            } catch (IOException | SecurityException unavailable) {
                files.complete = false;
                files.failed++;
            }
        }
        files.paths.sort(Comparator.comparing(Path::toString));
        for (Path path : files.paths) {
            checkInterrupted();
            Path relative = root.relativize(path);
            String key =
                    "file:"
                            + sha256(
                                    relative.toString()
                                            .replace(path.getFileSystem().getSeparator(), "/"));
            // 解析异常也保留来源的已知版本。未能完成遍历时，调用方不能据此把未见文件标记为缺失。
            seen.add(key);
            try {
                if (!path.toRealPath().equals(path)) throw new IOException("Source path changed");
                Source source = read(path, relative, key, known.get(key));
                if (source == null) unchanged++;
                else changes.add(source);
            } catch (IOException | IllegalArgumentException | SecurityException failure) {
                files.failed++;
                LoggerFactory.getLogger(GlobalLibraryScanner.class)
                        .warn(
                                "Global source {} skipped ({})",
                                key,
                                failure.getClass().getSimpleName());
            }
        }
        return new Scan(
                List.copyOf(changes),
                Set.copyOf(seen),
                unchanged,
                files.ignored,
                files.failed,
                files.complete);
    }

    private Source read(Path path, Path relative, String key, String known) throws IOException {
        String name = KnowledgeDocumentImporter.sourceName(path.getFileName().toString());
        String ext = name.substring(name.lastIndexOf('.') + 1).toLowerCase(Locale.ROOT);
        long limit =
                switch (ext) {
                    case "docx" -> KnowledgeDocumentImporter.MAX_DOCX;
                    case "pdf" -> KnowledgeDocumentImporter.MAX_PDF;
                    default -> 400_000;
                };
        var before =
                Files.readAttributes(path, BasicFileAttributes.class, LinkOption.NOFOLLOW_LINKS);
        if (!before.isRegularFile() || before.size() > limit)
            throw new IOException("Invalid document");
        if (known != null
                && known.equals(copyAndHash(path, key, limit, OutputStream.nullOutputStream()))) {
            return null;
        }

        // PDFBox 在输入旁生成临时文件。对变更文件只解析本次计算指纹的副本，原目录可只读挂载。
        Path copy = Files.createTempFile("global-source-", "." + ext);
        try {
            String raw;
            try (var output = Files.newOutputStream(copy)) {
                raw = copyAndHash(path, key, limit, output);
            }
            var after =
                    Files.readAttributes(
                            path, BasicFileAttributes.class, LinkOption.NOFOLLOW_LINKS);
            if (!Objects.equals(before.fileKey(), after.fileKey())
                    || before.size() != after.size()
                    || !before.lastModifiedTime().equals(after.lastModifiedTime())) {
                throw new IOException("Document changed during import");
            }
            var parsed =
                    importer.parseQueued(
                            copy,
                            name,
                            (done, total) -> {},
                            GlobalLibraryScanner::checkInterrupted);
            boolean markdown = ext.equals("md") || ext.equals("markdown");
            var body = normalize(parsed.content(), markdown);
            String title = field(body.front(), "title", 160);
            var heading = TITLE.matcher(body.content());
            if (title == null && heading.find()) title = label(heading.group(1), 160);
            if (title == null) title = label(name.substring(0, name.lastIndexOf('.')), 160);
            String topic = field(body.front(), "category", 64);
            if (topic == null && relative.getNameCount() > 1)
                topic = label(relative.getName(0).toString(), 64);
            return new Source(
                    key,
                    raw,
                    sha256(body.content()),
                    title == null ? "共享资料" : title,
                    topic == null ? "global" : topic,
                    name,
                    null,
                    field(body.front(), "description", 600),
                    List.of(),
                    body.content());
        } finally {
            Files.deleteIfExists(copy);
        }
    }

    private static String copyAndHash(Path path, String key, long limit, OutputStream output)
            throws IOException {
        var digest = sha();
        digest.update((FORMAT + "\0" + key + "\0").getBytes(StandardCharsets.UTF_8));
        try (var input = Files.newInputStream(path, LinkOption.NOFOLLOW_LINKS)) {
            byte[] buffer = new byte[16384];
            for (int n; (n = input.read(buffer)) != -1; ) {
                checkInterrupted();
                limit -= n;
                if (limit < 0) throw new IOException("Document grew beyond the import limit");
                digest.update(buffer, 0, n);
                output.write(buffer, 0, n);
            }
        }
        return HexFormat.of().formatHex(digest.digest());
    }

    private record Body(String front, String content) {}

    private static Body normalize(String text, boolean markdown) {
        String value = text.replace("\r\n", "\n").replace('\r', '\n');
        if (value.startsWith("\uFEFF")) value = value.substring(1);
        String front = "";
        var matcher = FRONT.matcher(value);
        if (markdown && matcher.find() && YAML_KEY.matcher(matcher.group(1)).find()) {
            front = matcher.group(1);
            value = value.substring(matcher.end());
        }
        value = value.strip();
        if (value.isEmpty()
                || KnowledgeText.split("check", value).stream()
                        .noneMatch(KnowledgeText::isEvidence)) {
            throw new IllegalArgumentException("No indexable document body");
        }
        return new Body(front, value);
    }

    // 只读单行标量，不执行 YAML 标签、别名、引用或其他元数据中的链接。
    private static String field(String front, String key, int max) {
        var match = Pattern.compile("(?m)^" + key + ":[ \\t]*(.*)$").matcher(front);
        if (!match.find()) return null;
        String text = match.group(1).strip();
        if (text.length() >= 2
                && (text.startsWith("\"") && text.endsWith("\"")
                        || text.startsWith("'") && text.endsWith("'")))
            text = text.substring(1, text.length() - 1);
        if (text.matches("^[|>][-+0-9]*$")) return null;
        return label(text, max);
    }

    private static String label(String value, int max) {
        String text = value.strip();
        if (text.isEmpty()
                || text.chars().anyMatch(Character::isISOControl)
                || text.startsWith("/")
                || text.contains("\\")
                || text.matches(".*[A-Za-z]:/.*")) return null;
        int end = Math.min(text.length(), max);
        if (Character.isHighSurrogate(text.charAt(end - 1))) end--;
        return text.substring(0, end);
    }

    private static MessageDigest sha() {
        try {
            return MessageDigest.getInstance("SHA-256");
        } catch (NoSuchAlgorithmException e) {
            throw new IllegalStateException(e);
        }
    }

    private static String sha256(String value) {
        return HexFormat.of().formatHex(sha().digest(value.getBytes(StandardCharsets.UTF_8)));
    }

    private static void checkInterrupted() {
        if (Thread.currentThread().isInterrupted()) throw new CancellationException();
    }

    private static final class Directory extends SimpleFileVisitor<Path> {
        final List<Path> paths = new ArrayList<>();
        int ignored;
        int failed;
        boolean complete;

        @Override
        public FileVisitResult preVisitDirectory(Path dir, BasicFileAttributes attributes)
                throws IOException {
            checkInterrupted();
            if (hidden(dir) || !dir.toRealPath().equals(dir)) {
                ignored++;
                return FileVisitResult.SKIP_SUBTREE;
            }
            return FileVisitResult.CONTINUE;
        }

        @Override
        public FileVisitResult visitFile(Path path, BasicFileAttributes attributes)
                throws IOException {
            checkInterrupted();
            String name = path.getFileName().toString();
            if (attributes.isRegularFile()
                    && !hidden(path)
                    && !name.startsWith("~$")
                    && name.matches("(?i).+\\.(md|markdown|txt|pdf|docx)$")) {
                paths.add(path);
            } else ignored++;
            return FileVisitResult.CONTINUE;
        }

        private static boolean hidden(Path path) throws IOException {
            return path.getFileName().toString().startsWith(".") || Files.isHidden(path);
        }

        @Override
        public FileVisitResult visitFileFailed(Path path, IOException failure) {
            failed++;
            complete = false;
            return FileVisitResult.CONTINUE;
        }

        @Override
        public FileVisitResult postVisitDirectory(Path dir, IOException failure) {
            if (failure != null) {
                failed++;
                complete = false;
            }
            return FileVisitResult.CONTINUE;
        }
    }
}
