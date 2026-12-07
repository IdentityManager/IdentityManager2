import gulp from 'gulp';
import concat from "gulp-concat";
import less from "gulp-less";
import csso from "gulp-csso";
import terser from "gulp-terser";
import { rm } from "node:fs/promises";

const tempDir = ".tmp", minifiedIdmName = 'idm.min.js';
const minifiedIdmFile = `${tempDir}/${minifiedIdmName}`;

const css = () => gulp.src('Assets/Content/Style.less')
    .pipe(less())
    .pipe(concat('Assets/Content/Style.css'))
    .pipe(gulp.dest('.'))
    .pipe(csso())
    .pipe(concat('Assets/Content/Style.min.css'))
    .pipe(gulp.dest('.'));

const minifyIdm = () => gulp.src('Assets/Scripts/App/idm.js')
    .pipe(terser())
    .pipe(concat(minifiedIdmName))
    .pipe(gulp.dest(tempDir));

const bundleJs = () => gulp.src([
    'Assets/Scripts/Libs/jquery.min.js',
    'Assets/Scripts/Libs/bootstrap.min.js',
    minifiedIdmFile
])
    .pipe(concat('Assets/Scripts/Bundle.js'))
    .pipe(gulp.dest('.'));

const cleanTemp = () => rm(tempDir, { recursive: true, force: true });

const js = gulp.series(minifyIdm, bundleJs, cleanTemp);
const main = gulp.parallel(css, js);

///
/// Exports
///
export {
    main as default,
    css,
    js
};