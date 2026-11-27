cmake_minimum_required(VERSION 3.20)
project(openmuse_qq_native LANGUAGES CXX)

# Linux x64 / arm64 only. Sources are OpenQQ's Linux launcher and LD_PRELOAD bootstrap, unchanged.
if(NOT CMAKE_SIZEOF_VOID_P EQUAL 8 OR NOT CMAKE_SYSTEM_NAME STREQUAL "Linux")
  message(FATAL_ERROR "openmuse-qq native bootstrap requires 64-bit Linux")
endif()

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
find_package(Threads REQUIRED)

add_executable(openqq-launch launch_linux.cpp)
target_link_libraries(openqq-launch PRIVATE Threads::Threads)
add_library(openqq-bootstrap SHARED bootstrap_linux.cpp)
target_compile_options(openqq-bootstrap PRIVATE -fvisibility=hidden)
target_link_libraries(openqq-bootstrap PRIVATE ${CMAKE_DL_LIBS} Threads::Threads)

set_target_properties(openqq-bootstrap PROPERTIES PREFIX "")
foreach(target openqq-launch openqq-bootstrap)
  set_target_properties(${target} PROPERTIES
    RUNTIME_OUTPUT_DIRECTORY "${CMAKE_CURRENT_SOURCE_DIR}/bin"
    LIBRARY_OUTPUT_DIRECTORY "${CMAKE_CURRENT_SOURCE_DIR}/bin")
endforeach()

# Mock QQ hosts for test/native-bootstrap.test.mjs (they never start a real QQ).
include(CTest)
if(BUILD_TESTING AND EXISTS "${CMAKE_CURRENT_SOURCE_DIR}/../test/native-fixture.cpp")
  add_library(QQNT SHARED ../test/native-fixture.cpp)
  set_target_properties(QQNT PROPERTIES PREFIX "")
  add_executable(openqq-fixture ../test/native-fixture.cpp)
  target_compile_definitions(openqq-fixture PRIVATE FIXTURE_HOST)
  add_executable(openqq-fixture-exe ../test/native-fixture.cpp)
  target_compile_definitions(openqq-fixture-exe PRIVATE FIXTURE_MAIN_EXE)
  set_target_properties(openqq-fixture-exe PROPERTIES ENABLE_EXPORTS ON)
  add_library(fixture-wrapper SHARED ../test/native-fixture.cpp)
  target_compile_definitions(fixture-wrapper PRIVATE FIXTURE_ADDON)
  set_target_properties(fixture-wrapper PROPERTIES PREFIX "" SUFFIX ".node")
  foreach(target QQNT openqq-fixture openqq-fixture-exe fixture-wrapper)
    target_link_libraries(${target} PRIVATE ${CMAKE_DL_LIBS} Threads::Threads)
    target_compile_options(${target} PRIVATE -O0)
  endforeach()
endif()
