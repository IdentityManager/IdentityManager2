import gulp from 'gulp';
import concat from "gulp-concat";
import less from "gulp-less";
import cleanCSS from "@aptuitiv/gulp-clean-css";

const css = () => gulp.src('Assets/Content/Style.less')
    .pipe(less())
    .pipe(concat('Assets/Content/Style.css'))
    .pipe(gulp.dest('.'))
    .pipe(cleanCSS())
    .pipe(concat('Assets/Content/Style.min.css'))
    .pipe(gulp.dest('.'));

const js = () => gulp.src([
    'Assets/Scripts/Libs/jquery.min.js',
    'Assets/Scripts/Libs/bootstrap.min.js',
    'Assets/Scripts/App/idm.js'
])
    .pipe(concat('Assets/Scripts/Bundle.js'))
    .pipe(gulp.dest('.'));

const main = gulp.parallel(css, js);

///
/// Exports
///
export {
    main as default,
    css,
    js
};