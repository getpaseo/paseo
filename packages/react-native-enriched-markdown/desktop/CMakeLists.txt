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

set(_enriched_md_resolve_script "${CMAKE_CURRENT_LIST_DIR}/resolve-highlight-config.mjs")
set(_enriched_md_gen_registry "${_enriched_md_cpp}/highlight/gen-registry.mjs")
set(_enriched_md_manifest "${_enriched_md_cpp}/highlight/grammar-versions.json")
set(_enriched_md_highlight_config "${CMAKE_CURRENT_BINARY_DIR}/highlight-config.cmake")
set(_enriched_md_generated_out "${CMAKE_CURRENT_BINARY_DIR}/generated")

find_program(NODE_EXECUTABLE node REQUIRED)
set(_enriched_md_resolve_args
  "${_enriched_md_resolve_script}"
  "--manifest" "${_enriched_md_manifest}"
  "--vendor-dir" "${_enriched_md_ts}"
  "--gen-registry" "${_enriched_md_gen_registry}"
  "--out" "${_enriched_md_generated_out}"
  "--cmake-out" "${_enriched_md_highlight_config}")
if(DEFINED RN_GPUI_PROJECT_ROOT AND NOT "${RN_GPUI_PROJECT_ROOT}" STREQUAL "")
  list(APPEND _enriched_md_resolve_args "--project-root" "${RN_GPUI_PROJECT_ROOT}")
endif()

execute_process(
  COMMAND "${NODE_EXECUTABLE}" ${_enriched_md_resolve_args}
  RESULT_VARIABLE _enriched_md_resolve_result
  OUTPUT_VARIABLE _enriched_md_resolve_stdout
  ERROR_VARIABLE _enriched_md_resolve_stderr)
if(NOT _enriched_md_resolve_result EQUAL 0)
  message(FATAL_ERROR "[react-native-enriched-markdown] Failed to resolve code highlight config:\n${_enriched_md_resolve_stdout}\n${_enriched_md_resolve_stderr}")
endif()

include("${_enriched_md_highlight_config}")
set_property(DIRECTORY APPEND PROPERTY CMAKE_CONFIGURE_DEPENDS
  "${_enriched_md_resolve_script}"
  "${_enriched_md_gen_registry}"
  "${_enriched_md_manifest}"
  ${ENRICHED_MARKDOWN_HIGHLIGHT_CONFIGURE_DEPENDS})

set(_enriched_md_cxx_sources
  "${_enriched_md_cpp}/parser/MD4CParser.cpp"
  "${_enriched_md_cpp}/parser/TextLinkRecognizer.cpp"
  "${_enriched_md_cpp}/highlight/CodeBlockHighlighter.cpp"
  "${_enriched_md_cpp}/highlight/CodeBlockLanguages.cpp")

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
