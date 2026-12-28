cmake_minimum_required(VERSION 3.18)

set(_enriched_md_cpp "${CMAKE_CURRENT_LIST_DIR}/../cpp")
set(_enriched_md_ts "${_enriched_md_cpp}/highlight/vendor")
set(_enriched_md_codegen "${RN_GPUI_PROJECT_ROOT}/desktop/autolink/codegen/EnrichedMarkdownTextSpec")

add_library(enriched_md_md4c OBJECT
  "${_enriched_md_cpp}/md4c/md4c.c")
target_include_directories(enriched_md_md4c PRIVATE "${_enriched_md_cpp}/md4c")
target_compile_definitions(enriched_md_md4c PRIVATE MD4C_USE_UTF8=1)
set_target_properties(enriched_md_md4c PROPERTIES
  C_STANDARD 11
  C_STANDARD_REQUIRED ON
  POSITION_INDEPENDENT_CODE ON)

# The consumer app's "enriched-markdown" block picks the grammars, resolved by the
# same module iOS and Android use. Paseo's GPUI project sits one directory below
# the app package.json, so both locations are passed.
set(_enriched_md_highlight_config "${CMAKE_CURRENT_BINARY_DIR}/highlight-config.cmake")
find_program(NODE_EXECUTABLE node REQUIRED)
execute_process(
  COMMAND "${NODE_EXECUTABLE}" "${_enriched_md_cpp}/highlight/resolve-highlight-config.mjs"
    --app-package-json "${RN_GPUI_PROJECT_ROOT}/package.json"
    --app-package-json "${RN_GPUI_PROJECT_ROOT}/../package.json"
    --custom-registry-dir "${CMAKE_CURRENT_BINARY_DIR}/generated"
    --cmake-out "${_enriched_md_highlight_config}"
  RESULT_VARIABLE _enriched_md_resolve_result
  OUTPUT_QUIET
  ERROR_VARIABLE _enriched_md_resolve_stderr)
if(NOT _enriched_md_resolve_result EQUAL 0)
  message(FATAL_ERROR "${_enriched_md_resolve_stderr}")
endif()

include("${_enriched_md_highlight_config}")
set_property(DIRECTORY APPEND PROPERTY CMAKE_CONFIGURE_DEPENDS
  ${ENRICHED_MARKDOWN_HIGHLIGHT_CONFIGURE_DEPENDS})

set(_enriched_md_cxx_sources
  "${_enriched_md_cpp}/parser/MD4CParser.cpp"
  "${_enriched_md_cpp}/parser/TextLinkRecognizer.cpp"
  "${_enriched_md_cpp}/highlight/CodeBlockHighlighter.cpp"
  "${_enriched_md_cpp}/highlight/CodeBlockLanguages.cpp"
  "${_enriched_md_cpp}/highlight/HighlightQuery.cpp")

set(_enriched_md_highlight_sources "")
set(_enriched_md_highlight_include_dirs "")

if(ENRICHED_MARKDOWN_CODE_HIGHLIGHT)
  add_library(enriched_md_ts_runtime OBJECT
    "${_enriched_md_ts}/tree-sitter/src/lib.c")
  target_include_directories(enriched_md_ts_runtime
    PRIVATE "${_enriched_md_ts}/tree-sitter/src"
    PUBLIC "${_enriched_md_ts}/tree-sitter/include")
  set_target_properties(enriched_md_ts_runtime PROPERTIES
    C_STANDARD 11
    C_STANDARD_REQUIRED ON
    POSITION_INDEPENDENT_CODE ON)
  if(NOT MSVC)
    target_compile_options(enriched_md_ts_runtime PRIVATE -fvisibility=hidden)
  endif()

  set(_enriched_md_grammar_objs "")
  foreach(_lang IN LISTS ENRICHED_MARKDOWN_HIGHLIGHT_LANGUAGES)
    set(_gdir "${_enriched_md_ts}/grammars/${_lang}")
    set(_gsrcs "${_gdir}/parser.c")
    if(EXISTS "${_gdir}/scanner.c")
      list(APPEND _gsrcs "${_gdir}/scanner.c")
    endif()
    add_library(enriched_md_ts_grammar_${_lang} OBJECT ${_gsrcs})
    target_include_directories(enriched_md_ts_grammar_${_lang} PRIVATE "${_gdir}")
    set_target_properties(enriched_md_ts_grammar_${_lang} PROPERTIES
      C_STANDARD 11
      C_STANDARD_REQUIRED ON
      POSITION_INDEPENDENT_CODE ON)
    if(NOT MSVC)
      target_compile_options(enriched_md_ts_grammar_${_lang} PRIVATE -fvisibility=hidden)
    endif()
    list(APPEND _enriched_md_grammar_objs "$<TARGET_OBJECTS:enriched_md_ts_grammar_${_lang}>")
  endforeach()

  list(APPEND _enriched_md_cxx_sources
    "${ENRICHED_MARKDOWN_HIGHLIGHT_GENERATED_DIR}/generated_registry.cpp")
  list(APPEND _enriched_md_highlight_sources
    "$<TARGET_OBJECTS:enriched_md_ts_runtime>"
    ${_enriched_md_grammar_objs})
  list(APPEND _enriched_md_highlight_include_dirs
    "${_enriched_md_ts}/tree-sitter/include"
    "${ENRICHED_MARKDOWN_HIGHLIGHT_GENERATED_DIR}")
endif()

add_library(enriched_md_core OBJECT ${_enriched_md_cxx_sources})
target_include_directories(enriched_md_core PRIVATE
  "${_enriched_md_cpp}/md4c"
  "${_enriched_md_cpp}/parser"
  "${_enriched_md_cpp}/highlight"
  ${_enriched_md_highlight_include_dirs})
target_compile_definitions(enriched_md_core PRIVATE MD4C_USE_UTF8=1)
if(ENRICHED_MARKDOWN_CODE_HIGHLIGHT)
  target_compile_definitions(enriched_md_core PRIVATE ENRICHED_MARKDOWN_CODE_HIGHLIGHT=1)
endif()
set_target_properties(enriched_md_core PROPERTIES
  CXX_STANDARD 20
  CXX_STANDARD_REQUIRED ON
  POSITION_INDEPENDENT_CODE ON)

set_property(GLOBAL APPEND PROPERTY RN_GPUI_PACKAGE_MODULE_SOURCES
  "$<TARGET_OBJECTS:enriched_md_md4c>"
  ${_enriched_md_highlight_sources}
  "$<TARGET_OBJECTS:enriched_md_core>"
  "${CMAKE_CURRENT_LIST_DIR}/cpp/GpuiMarkdownBridge.cpp"
  "${CMAKE_CURRENT_LIST_DIR}/cpp/GpuiMarkdownModule.cpp")

set_property(GLOBAL APPEND PROPERTY RN_GPUI_PACKAGE_MODULE_INSTALLERS enriched_markdown)

set_property(GLOBAL APPEND PROPERTY RN_GPUI_PACKAGE_MODULE_INCLUDE_DIRS
  "${CMAKE_CURRENT_LIST_DIR}/cpp"
  "${_enriched_md_cpp}/md4c"
  "${_enriched_md_cpp}/parser"
  "${_enriched_md_cpp}/highlight"
  ${_enriched_md_highlight_include_dirs}
  "${_enriched_md_codegen}")

if(DEFINED RN_GPUI_PREBUILT_ROOT_boost AND EXISTS "${RN_GPUI_PREBUILT_ROOT_boost}/boost/regex.hpp")
  set_property(GLOBAL APPEND PROPERTY RN_GPUI_PACKAGE_MODULE_INCLUDE_DIRS
    "${RN_GPUI_PREBUILT_ROOT_boost}")
endif()
if(DEFINED RN_GPUI_BOOST_ARCHIVE_DIR AND EXISTS "${RN_GPUI_BOOST_ARCHIVE_DIR}/boost_1_83_0/boost/regex.hpp")
  set_property(GLOBAL APPEND PROPERTY RN_GPUI_PACKAGE_MODULE_INCLUDE_DIRS
    "${RN_GPUI_BOOST_ARCHIVE_DIR}/boost_1_83_0")
endif()

# Sanitizer stress test for the bridge (cpp/tests/run-sanitized.sh). Off by default, so the app
# build never compiles it. The bridge and the shadow node are compiled again here with the sanitizer
# and the flags rn_gpui_modules uses; the script links them against the runtime from the build's own
# link list, leaving out rn_gpui_modules, whose copy of the bridge would be a second one. The props
# of the codegen are compiled here too: the archive that holds them also holds every other
# component, and linking it drags in the window host.
option(ENRICHED_MARKDOWN_STRESS_TEST "Build the objects of the enriched_md_stress test" OFF)
set(ENRICHED_MARKDOWN_STRESS_SANITIZER "address" CACHE STRING "Sanitizer for the stress test: address, thread or undefined")
if(ENRICHED_MARKDOWN_STRESS_TEST)
  add_library(enriched_md_stress_objects OBJECT EXCLUDE_FROM_ALL
    "${CMAKE_CURRENT_LIST_DIR}/cpp/tests/GpuiMarkdownBridgeStress.cpp"
    "${CMAKE_CURRENT_LIST_DIR}/cpp/GpuiMarkdownBridge.cpp"
    "${CMAKE_CURRENT_LIST_DIR}/cpp/EnrichedMarkdownGpuiShadowNodes.cpp"
    "${_enriched_md_codegen}/react/renderer/components/EnrichedMarkdownTextSpec/Props.cpp"
    "${_enriched_md_codegen}/react/renderer/components/EnrichedMarkdownTextSpec/EventEmitters.cpp")
  target_include_directories(enriched_md_stress_objects PRIVATE
    "$<TARGET_PROPERTY:rn_gpui_modules,INCLUDE_DIRECTORIES>")
  target_compile_definitions(enriched_md_stress_objects PRIVATE
    "$<TARGET_PROPERTY:rn_gpui_modules,COMPILE_DEFINITIONS>")
  target_compile_options(enriched_md_stress_objects PRIVATE
    "$<TARGET_PROPERTY:rn_gpui_modules,COMPILE_OPTIONS>"
    -O1 -g -fno-omit-frame-pointer "-fsanitize=${ENRICHED_MARKDOWN_STRESS_SANITIZER}")
  set_target_properties(enriched_md_stress_objects PROPERTIES
    CXX_STANDARD 20
    CXX_STANDARD_REQUIRED ON)
  # Everything the executable is made of besides the runtime: the sanitized objects and the parser.
  file(GENERATE OUTPUT "${CMAKE_BINARY_DIR}/enriched_md_stress.objects" CONTENT
    "$<JOIN:$<TARGET_OBJECTS:enriched_md_stress_objects>;$<TARGET_OBJECTS:enriched_md_md4c>;${_enriched_md_highlight_sources};$<TARGET_OBJECTS:enriched_md_core>,\n>\n")
endif()
